"""Kokoro TTS engine: model lifecycle + per-sentence streaming.

The model holds ~1 GB resident and, on Apple's MPS backend, that memory does
NOT return to the OS when the model is freed in-process (the torch/Metal
allocator keeps it). So instead of an in-process eviction (ineffective for
RAM), after `keep_warm_minutes` of inactivity the whole process SHUTS DOWN,
which is the only way to actually reclaim the RAM. launchd socket-activates the
server again on the next request (see the LaunchAgent's Sockets key), so this
is transparent to the user apart from a cold-start on the next read.

Yields sentence-level audio + alignment as it is generated.

`KokoroEngine` is the only class. It lazily loads the synthesis function from
the external `tts_kokoro` module, streams one event per sentence (splitting
text with `server.sentence_splitter.split_sentences`), and runs a background
watchdog that terminates the process after a period without any request.
`server.app` creates one engine and calls `note_activity` on every request.
"""

from __future__ import annotations

import asyncio
import base64
import gc
import os
import signal
import time

import numpy as np

from server.sentence_splitter import split_sentences


class KokoroEngine:
    """Owns the Kokoro synthesis function and the idle-shutdown timer.

    State:
        device: Torch device name passed to the synthesizer (e.g. "mps").
        keep_warm_minutes: Idle minutes (float) after which the process exits.
        _synth: The `tts_kokoro.synthesize` callable once loaded, else None.
        _last_used: Unix time (s) when the latest sentence synthesis began;
            0.0 before any.
        _last_activity: Unix time (s) of the latest request or watchdog start.
        _lock: asyncio.Lock serializing model loading.
        _idle_task: The running watchdog asyncio.Task, or None.
    """

    def __init__(self, device: str = "mps", keep_warm_minutes: int = 15):
        """Create an engine with no model loaded.

        Args:
            device: Device name for synthesis; default "mps".
            keep_warm_minutes: Idle window in minutes before self-exit;
                default 15. If the environment variable
                READALOUD_IDLE_MINUTES is set to a non-empty string, its value
                (converted with float, fractions allowed) replaces this
                argument and no minimum is applied.

        Raises:
            ValueError: If READALOUD_IDLE_MINUTES is non-empty and not a
                valid number.
        """
        self.device = device
        # Env override lets tests use a short idle window.
        env_min = os.environ.get("READALOUD_IDLE_MINUTES")
        self.keep_warm_minutes = float(env_min) if env_min else keep_warm_minutes
        self._synth = None
        self._last_used = 0.0
        self._last_activity = time.time()  # any request, not just synth
        self._lock = asyncio.Lock()
        self._idle_task: asyncio.Task | None = None

    def note_activity(self):
        """Mark the server as active (called on every request) so the idle
        shutdown timer resets.

        Sets the last-activity time to the current time.

        Returns:
            None.
        """
        self._last_activity = time.time()

    @property
    def loaded(self) -> bool:
        """bool: True once `ensure_loaded` has completed, else False."""
        return self._synth is not None

    @property
    def last_used_ts(self) -> float:
        """float: Unix time in seconds when the latest sentence synthesis
        started; 0.0 if no sentence has been synthesized."""
        return self._last_used

    async def ensure_loaded(self):
        """Load the Kokoro synthesizer once, if not already loaded.

        Imports `synthesize` from `tts_kokoro` and runs it once in a worker
        thread on the text "ok" with voice "af_heart" and language code "a"
        to force the pipeline to load. Concurrent callers wait on a lock and
        the load runs only once. Returns immediately if already loaded.

        Returns:
            None.

        Raises:
            ImportError: If `tts_kokoro` cannot be imported.
            Exception: Anything the warm-up synthesis raises; the engine then
                stays unloaded.
        """
        if self._synth is not None:
            return
        async with self._lock:
            if self._synth is not None:
                return
            from tts_kokoro import synthesize as kokoro_synth
            # Warm-up: forces the underlying pipeline to load.
            await asyncio.to_thread(kokoro_synth, "ok", "af_heart", "a", self.device)
            self._synth = kokoro_synth

    async def stream(
        self,
        text: str,
        voice: str,
        sentence_delimiter: str,
        max_sentence_word_count: int,
    ):
        """Async generator yielding (kind, payload) tuples.

        kind is one of "status", "sentence", "done", "error".

        Args:
            text: Text to speak. Split with `split_sentences`; empty or
                whitespace-only text yields no sentence events.
            voice: Kokoro voice name passed to the synthesizer, e.g.
                "af_heart".
            sentence_delimiter: Sentence-ender characters for the splitter.
            max_sentence_word_count: Max words per chunk (integer >= 1).

        Yields:
            Tuples (kind, payload dict), in this order:
            - ("status", {"phase": "model_loading"}) -- only if the model is
              not yet loaded;
            - ("status", {"phase": "model_ready"}) -- always;
            - for each chunk, 0-based idx in order: ("sentence", {"idx": int,
              "text": str, "sample_rate": int (Hz), "audio_b64": str (base64
              of the raw native-endian float32 samples),
              "words": [{"text": str, "start": float, "end": float}, ...]
              (as reported by the synthesizer)});
            - ("done", {}) after the last sentence.

        Never raises: any exception (load failure, synthesis failure) ends
        the stream with ("error", {"message": str(exception)}) instead of
        ("done", {}).
        """
        try:
            if not self.loaded:
                yield ("status", {"phase": "model_loading"})
                await self.ensure_loaded()
            yield ("status", {"phase": "model_ready"})

            sentences = split_sentences(text, sentence_delimiter, max_sentence_word_count)
            for idx, sent in enumerate(sentences):
                self._last_used = time.time()
                wav, sr, words = await asyncio.to_thread(
                    self._synth, sent, voice, "a", self.device
                )
                audio_b64 = base64.b64encode(
                    wav.astype(np.float32).tobytes()
                ).decode("ascii")
                yield ("sentence", {
                    "idx": idx,
                    "text": sent,
                    "sample_rate": sr,
                    "audio_b64": audio_b64,
                    "words": [
                        {"text": w.text, "start": w.start, "end": w.end} for w in words
                    ],
                })
            yield ("done", {})
        except Exception as e:
            yield ("error", {"message": str(e)})

    async def start_idle_watchdog(self):
        """Start the background idle-check task unless one is already running.

        Returns:
            None. A second call while the task is alive does nothing.
        """
        if self._idle_task is None or self._idle_task.done():
            self._idle_task = asyncio.create_task(self._idle_loop())

    async def _idle_loop(self):
        """Background loop: every 30 s check idleness and exit when exceeded.

        First resets the last-activity time to now. Shuts the process down
        (via `_shutdown_idle`) when the seconds since the last activity are
        strictly greater than keep_warm_minutes * 60, then returns.

        Returns:
            None.
        """
        # Reset the timer to "now" so a freshly (socket-)activated server gets
        # the full idle window before it decides to exit.
        self._last_activity = time.time()
        while True:
            await asyncio.sleep(30)
            idle_for = time.time() - self._last_activity
            if idle_for > self.keep_warm_minutes * 60:
                self._shutdown_idle()
                return

    def _shutdown_idle(self):
        """Exit the process after idle so its ~1 GB of RAM is returned to the
        OS. launchd re-activates the server on the next request. Freeing the
        model in-process does NOT reclaim the RAM on MPS, so a full exit is the
        only effective option.

        Prints a notice, tries to call `tts_kokoro.unload()` (any exception
        from it is ignored), runs garbage collection, then sends SIGTERM to
        the current process.

        Returns:
            None.
        """
        print(
            f"[readaloud] idle for >{self.keep_warm_minutes} min — shutting down "
            "to free RAM (launchd will restart on the next request)",
            flush=True,
        )
        # Release the GPU cache first (tidy), then signal uvicorn to stop.
        try:
            from tts_kokoro import unload
            unload()
        except Exception:
            pass
        gc.collect()
        os.kill(os.getpid(), signal.SIGTERM)

    def set_keep_warm(self, minutes: int):
        """Change the idle window.

        Args:
            minutes: New window in minutes; converted with int() (fractions
                are truncated) and raised to at least 1, so 0 or negative
                values become 1.

        Returns:
            None.

        Raises:
            ValueError, TypeError: If `minutes` cannot be converted by int().
        """
        self.keep_warm_minutes = max(1, int(minutes))
