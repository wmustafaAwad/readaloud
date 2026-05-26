"""Kokoro TTS engine: model lifecycle + per-sentence streaming.

Loads the model on first use, evicts after `keep_warm_minutes` of idleness.
Yields sentence-level audio + alignment as it is generated.
"""

from __future__ import annotations

import asyncio
import base64
import gc
import time

import numpy as np

from server.sentence_splitter import split_sentences


class KokoroEngine:
    def __init__(self, device: str = "mps", keep_warm_minutes: int = 15):
        self.device = device
        self.keep_warm_minutes = keep_warm_minutes
        self._synth = None
        self._last_used = 0.0
        self._lock = asyncio.Lock()
        self._idle_task: asyncio.Task | None = None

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
        while True:
            await asyncio.sleep(30)
            if self.loaded and self._last_used > 0:
                idle_for = time.time() - self._last_used
                if idle_for > self.keep_warm_minutes * 60:
                    self._synth = None
                    gc.collect()

    def set_keep_warm(self, minutes: int):
        self.keep_warm_minutes = max(1, int(minutes))
