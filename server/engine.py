"""Kokoro TTS engine: model lifecycle + per-sentence streaming.

The model holds ~1 GB resident and, on Apple's MPS backend, that memory does
NOT return to the OS when the model is freed in-process (the torch/Metal
allocator keeps it). So instead of an in-process eviction (ineffective for
RAM), after `keep_warm_minutes` of inactivity the whole process SHUTS DOWN,
which is the only way to actually reclaim the RAM. launchd socket-activates the
server again on the next request (see the LaunchAgent's Sockets key), so this
is transparent to the user apart from a cold-start on the next read.

Yields sentence-level audio + alignment as it is generated.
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
    def __init__(self, device: str = "mps", keep_warm_minutes: int = 15):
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
        shutdown timer resets."""
        self._last_activity = time.time()

    @property
    def loaded(self) -> bool:
        return self._synth is not None

    @property
    def last_used_ts(self) -> float:
        return self._last_used

    async def ensure_loaded(self):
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
        if self._idle_task is None or self._idle_task.done():
            self._idle_task = asyncio.create_task(self._idle_loop())

    async def _idle_loop(self):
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
        only effective option."""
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
        self.keep_warm_minutes = max(1, int(minutes))
