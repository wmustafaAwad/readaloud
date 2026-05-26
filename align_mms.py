"""Forced alignment via torchaudio.pipelines.MMS_FA.

Given a TTS-generated waveform and the reference text, returns word-level
(word, start_s, end_s) triples. Uses Wav2Vec2 acoustic model trained for
multi-lingual forced alignment (1100+ languages).
"""

from __future__ import annotations

import re

import numpy as np
import torch
import torchaudio


_BUNDLE = torchaudio.pipelines.MMS_FA
_CACHE: dict = {}  # holds model/tokenizer/aligner once loaded


def _ensure_loaded(device: str):
    if _CACHE.get("device") != device:
        _CACHE["model"] = _BUNDLE.get_model().to(device).eval()
        _CACHE["tokenizer"] = _BUNDLE.get_tokenizer()
        _CACHE["aligner"] = _BUNDLE.get_aligner()
        _CACHE["device"] = device
    return _CACHE["model"], _CACHE["tokenizer"], _CACHE["aligner"]


def _normalize_words(text: str) -> list[str]:
    """Split text into MMS-friendly word tokens (lowercased, no punctuation)."""
    return [w for w in re.findall(r"[A-Za-z']+", text.lower()) if w]


def align(wav: np.ndarray, sample_rate: int, text: str, device: str = "cpu") -> list:
    """Run MMS_FA forced alignment.

    Args:
        wav: 1-D float32 numpy array, mono.
        sample_rate: source sample rate; resampled to 16 kHz internally.
        text: reference text that the audio speaks.
        device: "cpu" / "mps" / "cuda".

    Returns:
        List of common.Word(text, start_s, end_s) covering each word in `text`
        (after punctuation stripping). Empty if no alignable words found.
    """
    from common import Word

    model, tokenizer, aligner = _ensure_loaded(device)

    waveform = torch.from_numpy(np.asarray(wav, dtype=np.float32))
    if waveform.ndim == 1:
        waveform = waveform.unsqueeze(0)
    if sample_rate != _BUNDLE.sample_rate:
        waveform = torchaudio.functional.resample(waveform, sample_rate, _BUNDLE.sample_rate)
    waveform = waveform.to(device)

    words = _normalize_words(text)
    if not words:
        return []

    with torch.inference_mode():
        emission, _ = model(waveform)

    token_spans = aligner(emission[0], tokenizer(words))

    num_frames = emission.size(1)
    ratio = waveform.size(1) / num_frames  # samples per frame
    sr = float(_BUNDLE.sample_rate)

    out = []
    for word, spans in zip(words, token_spans):
        if not spans:
            continue
        start_s = spans[0].start * ratio / sr
        end_s = spans[-1].end * ratio / sr
        out.append(Word(text=word, start=start_s, end=end_s))
    return out
