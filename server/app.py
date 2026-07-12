"""ReadAloud local TTS server.

Endpoints:
  POST /tts/stream     -- Server-Sent Events stream of sentence-level audio
  GET  /model/status   -- whether the model is loaded + last used time
  GET  /voices         -- map of model -> list of voice names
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
    return {"kokoro": KOKORO_VOICES, "vibevoice": []}


@app.get("/model/status")
def model_status():
    return {
        "loaded": engine.loaded,
        "model": "kokoro",
        "last_used_ts": engine.last_used_ts,
    }


@app.post("/tts/stream")
async def tts_stream(req: TTSStreamRequest):
    if req.model != "kokoro":
        return EventSourceResponse(_error_stream(f"Unsupported model: {req.model}"))

    async def event_gen():
        async for kind, payload in engine.stream(
            req.text,
            req.voice,
            req.sentence_delimiter,
            req.max_sentence_word_count,
        ):
            yield {"event": kind, "data": json.dumps(payload)}

    return EventSourceResponse(event_gen())


async def _error_stream(msg: str):
    yield {"event": "error", "data": json.dumps({"message": msg})}
