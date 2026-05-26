# TTS + Forced Alignment Demo — Design

**Date:** 2026-05-26
**Status:** Draft

## Goal

A standalone, runnable demo that:

1. Synthesizes one sentence with **Kokoro** TTS and emits the *built-in* word/phoneme alignment Kokoro already produces.
2. Synthesizes the same sentence with **Microsoft `VibeVoice-Realtime-0.5B`** (no native alignment).
3. Runs **forced alignment** on the VibeVoice audio using `torchaudio.pipelines.MMS_FA` (wav2vec2-based) to recover word-level timestamps after the fact.
4. Prints word→time tables and writes SRT subtitle files for both engines, so the user can visually see alignment quality on each.

Non-goals: multi-speaker dialog, voice cloning, batch processing, web UI, evaluation harness.

## Platform / Environment

- macOS (Darwin 24.5.0), Apple Silicon assumed
- Python 3.11 in a local `./.venv`
- PyTorch with MPS backend; CPU fallback enabled (`PYTORCH_ENABLE_MPS_FALLBACK=1`) because some VibeVoice / Kokoro ops aren't on MPS yet
- Models cached in HuggingFace's default cache (`~/.cache/huggingface`)

## Components

### `tts_kokoro.py`
- Uses the `kokoro` PyPI package (wraps `hexgrad/Kokoro-82M`).
- API: `synthesize(text: str, voice: str = "af_heart") -> (wav: np.ndarray, sample_rate: int, alignment: list[Word])`
- Kokoro's pipeline produces per-token timing via its G2P + duration predictor. We collect `(word, start_s, end_s)` triples from the generator output and return them as the alignment.

### `tts_vibevoice.py`
- Loads `microsoft/VibeVoice-Realtime-0.5B` via the inference path documented in that HF repo (Transformers `AutoModel` + the repo's processor, or its provided pipeline class).
- API: `synthesize(text: str) -> (wav: np.ndarray, sample_rate: int)`
- No alignment returned — alignment comes from the next component.

### `align_mms.py`
- Wraps `torchaudio.pipelines.MMS_FA`.
- API: `align(wav: np.ndarray, sample_rate: int, text: str) -> list[Word]`
- Resamples to 16 kHz (MMS_FA's expected rate), tokenizes the reference text into the model's character vocab, runs the model, then uses `torchaudio.functional.forced_align` to get frame-level alignment, then collapses to word-level `(word, start_s, end_s)`.

### `demo.py`
- CLI entry. Defaults: `text = "The quick brown fox jumps over the lazy dog near the riverbank at sunset."`
- Steps: synth Kokoro → save wav + SRT, print table. Synth VibeVoice → save wav, align with MMS, save SRT, print table.
- Output goes to `./out/`.

## Data flow

```
text ──► Kokoro ──► wav + native alignment ──► out/kokoro.{wav,srt}, table
text ──► VibeVoice ──► wav ──┐
                              ├─► MMS_FA(wav, text) ──► alignment ──► out/vibevoice.{wav,srt}, table
text ─────────────────────────┘
```

A single `Word = {text: str, start: float, end: float}` dataclass is shared across both engines so the SRT writer and printer don't care which source produced it.

## Error handling

- Kokoro install failure → fail at import; the demo cannot proceed without it. Print a clear pip command.
- VibeVoice download failure → the HF mirror or repo may move; if `microsoft/VibeVoice-Realtime-0.5B` is unavailable, fail with an actionable message pointing the user to alternative mirrors (`aoi-ot/VibeVoice-1.5B`, `aoi-ot/VibeVoice-Large`).
- MPS op not implemented → already handled by `PYTORCH_ENABLE_MPS_FALLBACK=1`; we set it in `demo.py` before any torch import.
- MMS_FA cannot align a word (e.g., out-of-vocab) → MMS_FA's tokenizer maps unknown chars to a star token; we keep the word with whatever span the aligner gives it and log a warning, rather than failing the run.

## Testing

This is a demo, not a library. Verification is manual:
- Run `python demo.py`, listen to both wavs, inspect both SRTs in a player (e.g., VLC), confirm captions are roughly in sync.
- A printed timing table is the primary artifact to eyeball.

No automated tests required.

## Dependencies

`requirements.txt`:
- `torch`, `torchaudio` (PyPI MPS-capable wheels)
- `kokoro` (and its phonemizer / espeak-ng dependency — espeak-ng installed via Homebrew if missing)
- `transformers`, `accelerate`, `huggingface_hub` (for VibeVoice)
- `soundfile`, `numpy`

`espeak-ng` is a system dep for Kokoro's G2P; install via `brew install espeak-ng` if not present. The README/run script will check for it.

## Open questions / risks

- **VibeVoice-Realtime-0.5B API surface** isn't fully known until we read the HF repo's README and example. The component boundary above is firm; the inside of `tts_vibevoice.py` will follow whatever the repo recommends (custom pipeline class, `AutoModel.from_pretrained` with `trust_remote_code=True`, etc.).
- **Kokoro's alignment granularity** is per-token, not always per-word. If a "word" in the input text is split into multiple tokens, we'll merge them by collapsing consecutive tokens until whitespace; this is straightforward but worth noting.
- **MMS_FA on TTS-clean audio** is generally very accurate; quality risk is low.
