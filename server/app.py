"""ReadAloud local TTS server.

Endpoints:
  POST /tts/stream     -- Server-Sent Events stream of sentence-level audio
  GET  /model/status   -- whether the model is loaded + last used time
  GET  /voices         -- map of model -> list of voice names

This module builds the FastAPI `app` and a single module-level `engine`
(`KokoroEngine`, device "mps", 15 idle minutes by default). CORS allows any
origin, method and header. An HTTP middleware records every request as
activity on the engine (resetting the idle-shutdown timer) and adds the header
`Access-Control-Allow-Private-Network: true` to every response. On startup the
engine's idle watchdog is started. `server.launchd_serve` runs this app under
uvicorn.
"""

from __future__ import annotations

import json

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from sse_starlette.sse import EventSourceResponse

from server.engine import KokoroEngine
from server.schemas import TTSStreamRequest

app = FastAPI(title="ReadAloud TTS", version="0.1.0")

# The Chrome extension issues fetch() from a content script — origin varies.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def _private_network_access(request, call_next):
    """HTTP middleware: count the request as activity and add the PNA header.

    Args:
        request: Incoming Starlette request (any path or method).
        call_next: Callable that runs the rest of the app and returns the
            response.

    Returns:
        The downstream response with the header
        `Access-Control-Allow-Private-Network: true` set (value "true").
    """
    # Any request counts as activity — resets the idle-shutdown timer.
    engine.note_activity()
    # Chrome's PNA: HTTPS pages fetching http://127.0.0.1 require this header,
    # otherwise the preflight fails silently and the actual request never lands.
    response = await call_next(request)
    response.headers["Access-Control-Allow-Private-Network"] = "true"
    return response

engine = KokoroEngine(device="mps", keep_warm_minutes=15)


@app.on_event("startup")
async def _startup():
    """Startup hook: start the engine's idle-shutdown watchdog task.

    Returns:
        None.
    """
    await engine.start_idle_watchdog()


# Known Kokoro voices (from the Kokoro-82M model card).
KOKORO_VOICES = [
    "af_heart", "af_bella", "af_nicole", "af_sarah", "af_sky",
    "am_adam", "am_michael",
    "bf_emma", "bf_isabella",
    "bm_george", "bm_lewis",
]


@app.get("/voices")
def voices():
    """Handle GET /voices.

    Returns:
        dict: {"kokoro": KOKORO_VOICES, "vibevoice": []} -- the 11 known
        Kokoro voice names in fixed order, and an always-empty list for
        "vibevoice".
    """
    return {"kokoro": KOKORO_VOICES, "vibevoice": []}


@app.get("/model/status")
def model_status():
    """Handle GET /model/status.

    Returns:
        dict: {"loaded": bool (True once the model has been loaded),
        "model": "kokoro", "last_used_ts": float, Unix time in seconds of the
        most recent sentence synthesis start; 0.0 if nothing has been
        synthesized yet}.
    """
    return {
        "loaded": engine.loaded,
        "model": "kokoro",
        "last_used_ts": engine.last_used_ts,
    }


@app.post("/tts/stream")
async def tts_stream(req: TTSStreamRequest):
    """Handle POST /tts/stream: stream synthesized sentences as SSE.

    Args:
        req: Validated request body (see `TTSStreamRequest`). `text`,
            `voice`, `sentence_delimiter` and `max_sentence_word_count` are
            forwarded to the engine; `num_initial_sentences` is not used.

    Returns:
        EventSourceResponse: Server-Sent Events. Each event's name is the
        engine's kind ("status", "sentence", "done" or "error") and its data
        is the JSON-encoded payload. If `req.model` is not exactly "kokoro"
        (case-sensitive) the stream is a single "error" event with message
        "Unsupported model: <model>" and the HTTP status is still 200.
    """
    if req.model != "kokoro":
        return EventSourceResponse(_error_stream(f"Unsupported model: {req.model}"))

    async def event_gen():
        """Yield one SSE dict {"event": kind, "data": JSON string} per engine event."""
        async for kind, payload in engine.stream(
            req.text,
            req.voice,
            req.sentence_delimiter,
            req.max_sentence_word_count,
        ):
            yield {"event": kind, "data": json.dumps(payload)}

    return EventSourceResponse(event_gen())


async def _error_stream(msg: str):
    """Async generator yielding exactly one SSE "error" event.

    Args:
        msg: Error text placed in the payload.

    Yields:
        dict: {"event": "error", "data": '{"message": <msg>}'} (JSON string).
    """
    yield {"event": "error", "data": json.dumps({"message": msg})}
