"""Kokoro TTS with native (per-word) alignment.

Kokoro's pipeline yields a generator of Result objects. Each Result has
`.audio` (1-D tensor, 24 kHz) and `.tokens` (list of MToken with
`.text`, `.start_ts`, `.end_ts` in seconds). We aggregate across segments
into a single waveform and a flat word list.
"""

from __future__ import annotations

import numpy as np
import torch

from common import Word


_PIPELINE = None  # lazy
_PIPE_KEY: tuple | None = None  # (lang_code, device)


def _ensure_pipeline(lang_code: str, device: str):
    global _PIPELINE, _PIPE_KEY
    key = (lang_code, device)
    if _PIPELINE is None or _PIPE_KEY != key:
        from kokoro import KPipeline
        _PIPELINE = KPipeline(
            lang_code=lang_code,
            repo_id="hexgrad/Kokoro-82M",
            device=device,
        )
        _PIPE_KEY = key
    return _PIPELINE


def unload() -> None:
    """Free the loaded Kokoro model and release cached GPU/CPU memory.

    The model weights are held by the module-global `_PIPELINE`; clearing the
    engine's function reference alone does NOT free them. We must drop this
    global too, then run gc and empty the torch allocator caches so the memory
    is actually returned rather than kept in torch's caching allocator.
    """
    global _PIPELINE, _PIPE_KEY
    _PIPELINE = None
    _PIPE_KEY = None
    import gc
    gc.collect()
    try:
        if hasattr(torch, "mps") and torch.backends.mps.is_available():
            torch.mps.empty_cache()
    except Exception:
        pass
    try:
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def synthesize(
    text: str,
    voice: str = "af_heart",
    lang_code: str = "a",      # 'a' = American English
    device: str = "cpu",
) -> tuple[np.ndarray, int, list[Word]]:
    """Synthesize `text` with Kokoro and return (wav, sample_rate, alignment).

    Sample rate is 24 kHz (Kokoro's fixed output rate).
    """
    pipe = _ensure_pipeline(lang_code, device)
    sr = 24000

    audio_chunks: list[np.ndarray] = []
    words: list[Word] = []
    seg_offset = 0.0  # running offset across multi-segment outputs

    for result in pipe(text, voice=voice):
        audio = _as_numpy(result.audio)
        audio_chunks.append(audio)

        for tok in (result.tokens or []):
            txt = (tok.text or "").strip()
            if not txt:
                continue
            if tok.start_ts is None or tok.end_ts is None:
                continue
            # We KEEP pure-punctuation tokens. Kokoro speaks several of them
            # (e.g. "→" is pronounced "right arrow", "&" as "and") and produces
            # real audio for them with valid start/end timing. Dropping them
            # creates an alignment gap during which the audio is speaking but
            # the highlighter has no entry to activate. The client wraps the
            # corresponding source-text symbol as a "symbol" range so the two
            # sides align 1:1.
            words.append(Word(
                text=txt,
                start=float(tok.start_ts) + seg_offset,
                end=float(tok.end_ts) + seg_offset,
            ))

        seg_offset += len(audio) / sr

    wav = np.concatenate(audio_chunks) if audio_chunks else np.zeros(0, dtype=np.float32)
    return wav, sr, words


def _as_numpy(audio) -> np.ndarray:
    if isinstance(audio, torch.Tensor):
        return audio.detach().cpu().to(torch.float32).numpy()
    return np.asarray(audio, dtype=np.float32)
