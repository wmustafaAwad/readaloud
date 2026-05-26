# Kokoro + VibeVoice Forced-Alignment Demo Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A single Python CLI that synthesizes one sentence with Kokoro (using its built-in alignment) and Microsoft VibeVoice-Realtime-0.5B (alignment recovered via `torchaudio.pipelines.MMS_FA`), then writes WAV + SRT for both and prints word-timestamp tables.

**Architecture:** Three small modules with one shared `Word(text, start, end)` dataclass. `tts_kokoro` returns (wav, sr, alignment); `tts_vibevoice` returns (wav, sr); `align_mms` produces alignment from (wav, sr, text). `demo.py` orchestrates and emits SRT + stdout tables. Everything CPU/MPS-friendly on Apple Silicon with `PYTORCH_ENABLE_MPS_FALLBACK=1`.

**Tech Stack:** Python 3.11 + venv, PyTorch w/ MPS, torchaudio MMS_FA, kokoro PyPI package, transformers + VibeVoice-Realtime-0.5B from HuggingFace, soundfile, numpy.

**Spec:** [docs/superpowers/specs/2026-05-26-tts-alignment-demo-design.md](../specs/2026-05-26-tts-alignment-demo-design.md)

**Note on testing:** Per the spec, this is a demo, not a library — no automated test suite. Verification is *manual auditory + visual inspection* after each module is built. Each task includes a concrete verification step.

---

## File Structure

```
readaloud/
├── .venv/                  (created in Task 1)
├── requirements.txt        (Task 1)
├── common.py               (Task 3 — Word dataclass, SRT writer, table printer)
├── align_mms.py            (Task 4 — MMS_FA wrapper)
├── tts_kokoro.py           (Task 5 — Kokoro + native alignment)
├── tts_vibevoice.py        (Task 6 — VibeVoice synthesis)
├── demo.py                 (Task 7 — CLI orchestrator)
└── out/                    (already exists)
    ├── kokoro.wav
    ├── kokoro.srt
    ├── vibevoice.wav
    └── vibevoice.srt
```

---

## Task 1: Bootstrap environment and system deps

**Files:**
- Create: `requirements.txt`
- Create: `.gitignore`

- [ ] **Step 1: Check / install espeak-ng (system dep for Kokoro's G2P)**

Run: `which espeak-ng || brew install espeak-ng`
Expected: prints a path like `/opt/homebrew/bin/espeak-ng`. If not installed, Homebrew installs it (takes ~30 s).

- [ ] **Step 2: Create venv**

Run: `python3.11 -m venv .venv`
Expected: no output, `.venv/bin/python` exists.

- [ ] **Step 3: Write `requirements.txt`**

```text
# Torch + audio (MPS-capable wheels)
torch>=2.4
torchaudio>=2.4

# Kokoro TTS (with native alignment)
kokoro>=0.9.4
soundfile
numpy

# VibeVoice via Transformers
transformers>=4.46
accelerate
huggingface_hub
```

- [ ] **Step 4: Write `.gitignore`**

```gitignore
.venv/
out/*.wav
out/*.srt
__pycache__/
*.pyc
.DS_Store
```

- [ ] **Step 5: Install Python deps**

Run: `.venv/bin/pip install --upgrade pip && .venv/bin/pip install -r requirements.txt`
Expected: completes without error; torch, torchaudio, kokoro, transformers all install. May take 3–5 minutes on first run.

- [ ] **Step 6: Verify torch + MPS**

Run: `.venv/bin/python -c "import torch; print('mps_available:', torch.backends.mps.is_available())"`
Expected: `mps_available: True`.

- [ ] **Step 7: Commit**

```bash
git add requirements.txt .gitignore
git commit -m "Bootstrap venv and pin dependencies"
```

---

## Task 2: Pre-fetch model weights (catches network failures before any code)

**Files:** none (warms HuggingFace cache)

- [ ] **Step 1: Pre-fetch Kokoro weights**

Run:
```bash
.venv/bin/python -c "from kokoro import KPipeline; KPipeline(lang_code='a')"
```
Expected: downloads ~330MB on first run, then exits silently. If it fails on espeak-ng lookup, ensure `espeak-ng` is on PATH.

- [ ] **Step 2: Pre-fetch VibeVoice-Realtime-0.5B**

Run:
```bash
.venv/bin/python -c "from huggingface_hub import snapshot_download; snapshot_download(repo_id='microsoft/VibeVoice-Realtime-0.5B')"
```
Expected: downloads model files (~1–2 GB) to `~/.cache/huggingface/hub/`. If the repo has moved/been pulled, this fails with 404 — see fallback in Task 6.

- [ ] **Step 3: Pre-fetch MMS_FA**

Run:
```bash
.venv/bin/python -c "import torchaudio; m = torchaudio.pipelines.MMS_FA.get_model(); print('mms_fa ok')"
```
Expected: downloads ~1 GB on first run, then prints `mms_fa ok`.

No commit — these are just cache warmups.

---

## Task 3: `common.py` — shared types and output helpers

**Files:**
- Create: `common.py`

- [ ] **Step 1: Write `common.py`**

```python
"""Shared types and output helpers for the TTS alignment demo."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Iterable


@dataclass(frozen=True)
class Word:
    """A single aligned word with start/end times in seconds."""
    text: str
    start: float
    end: float


def write_srt(words: Iterable[Word], path: str | Path) -> None:
    """Write SRT subtitles, one cue per word."""
    path = Path(path)
    lines: list[str] = []
    for i, w in enumerate(words, start=1):
        lines.append(str(i))
        lines.append(f"{_srt_time(w.start)} --> {_srt_time(w.end)}")
        lines.append(w.text)
        lines.append("")
    path.write_text("\n".join(lines), encoding="utf-8")


def _srt_time(t: float) -> str:
    h = int(t // 3600)
    m = int((t % 3600) // 60)
    s = int(t % 60)
    ms = int(round((t - int(t)) * 1000))
    if ms == 1000:  # rounding edge
        s += 1
        ms = 0
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def print_alignment_table(title: str, words: Iterable[Word]) -> None:
    """Print a fixed-width table of (word, start, end, dur) to stdout."""
    print(f"\n=== {title} ===")
    print(f"{'word':<20} {'start':>8} {'end':>8} {'dur':>8}")
    print("-" * 48)
    for w in words:
        print(f"{w.text[:20]:<20} {w.start:>8.3f} {w.end:>8.3f} {w.end - w.start:>8.3f}")
```

- [ ] **Step 2: Smoke-test the SRT writer**

Run:
```bash
.venv/bin/python -c "
from common import Word, write_srt, print_alignment_table
ws = [Word('hello', 0.0, 0.4), Word('world', 0.5, 1.0)]
write_srt(ws, '/tmp/test.srt')
print(open('/tmp/test.srt').read())
print_alignment_table('smoke', ws)
"
```
Expected: prints two SRT cues with `00:00:00,000 --> 00:00:00,400` etc., then a table.

- [ ] **Step 3: Commit**

```bash
git add common.py
git commit -m "Add Word dataclass, SRT writer, and table printer"
```

---

## Task 4: `align_mms.py` — wav2vec2 forced alignment

**Files:**
- Create: `align_mms.py`

- [ ] **Step 1: Write `align_mms.py`**

```python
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
import torchaudio.functional as F

from common import Word


_BUNDLE = torchaudio.pipelines.MMS_FA
_MODEL = None  # lazy
_TOKENIZER = None  # lazy
_ALIGNER = None  # lazy


def _ensure_loaded(device: str) -> None:
    global _MODEL, _TOKENIZER, _ALIGNER
    if _MODEL is None:
        _MODEL = _BUNDLE.get_model().to(device).eval()
        _TOKENIZER = _BUNDLE.get_tokenizer()
        _ALIGNER = _BUNDLE.get_aligner()


def _normalize_words(text: str) -> list[str]:
    """Split text into MMS-friendly word tokens (lowercased, stripped of punctuation)."""
    return [w for w in re.findall(r"[A-Za-z']+", text.lower()) if w]


def align(wav: np.ndarray, sample_rate: int, text: str, device: str = "cpu") -> list[Word]:
    """Run MMS_FA forced alignment.

    Args:
        wav: 1-D float32 numpy array, mono.
        sample_rate: source sample rate; resampled to 16 kHz internally.
        text: reference text that the audio speaks.
        device: "cpu" / "mps" / "cuda".

    Returns:
        List of Word(text, start_s, end_s) covering each word in `text`
        (after punctuation stripping). Empty if no alignable words found.
    """
    _ensure_loaded(device)

    waveform = torch.from_numpy(np.asarray(wav, dtype=np.float32)).unsqueeze(0)
    if sample_rate != _BUNDLE.sample_rate:
        waveform = torchaudio.functional.resample(waveform, sample_rate, _BUNDLE.sample_rate)
    waveform = waveform.to(device)

    words = _normalize_words(text)
    if not words:
        return []

    with torch.inference_mode():
        emission, _ = _MODEL(waveform)

    token_spans = _ALIGNER(emission[0], _TOKENIZER(words))

    # Frame rate: how many audio samples per emission frame.
    num_frames = emission.size(1)
    ratio = waveform.size(1) / num_frames  # samples per frame
    sr = float(_BUNDLE.sample_rate)

    out: list[Word] = []
    for word, spans in zip(words, token_spans):
        if not spans:
            continue
        start_frame = spans[0].start
        end_frame = spans[-1].end
        start_s = start_frame * ratio / sr
        end_s = end_frame * ratio / sr
        out.append(Word(text=word, start=start_s, end=end_s))
    return out
```

- [ ] **Step 2: Sanity-check with a known-good audio file**

We don't have one yet — defer verification to Task 7 (end-to-end run). For now confirm import works:
```bash
.venv/bin/python -c "import align_mms; print('import ok')"
```
Expected: `import ok`.

- [ ] **Step 3: Commit**

```bash
git add align_mms.py
git commit -m "Add MMS_FA forced alignment wrapper"
```

---

## Task 5: `tts_kokoro.py` — Kokoro synthesis with native alignment

**Files:**
- Create: `tts_kokoro.py`

- [ ] **Step 1: Write `tts_kokoro.py`**

```python
"""Kokoro TTS with native (per-token) alignment.

Kokoro's pipeline yields a generator of segments where each segment
provides per-token timing via the duration predictor. We aggregate
tokens into words by collapsing on whitespace.
"""

from __future__ import annotations

import re

import numpy as np
import torch

from common import Word


_PIPELINE = None  # lazy


def _ensure_pipeline(lang_code: str, device: str):
    global _PIPELINE
    if _PIPELINE is None:
        from kokoro import KPipeline
        _PIPELINE = KPipeline(lang_code=lang_code, device=device)
    return _PIPELINE


def synthesize(
    text: str,
    voice: str = "af_heart",
    lang_code: str = "a",      # 'a' = American English
    device: str = "cpu",
) -> tuple[np.ndarray, int, list[Word]]:
    """Synthesize `text` with Kokoro and return (wav, sample_rate, alignment).

    Sample rate is fixed at 24 kHz (Kokoro's output).
    """
    pipe = _ensure_pipeline(lang_code, device)

    audio_chunks: list[np.ndarray] = []
    words: list[Word] = []
    cursor = 0.0  # seconds, running offset between segments
    sr = 24000

    for result in pipe(text, voice=voice):
        # Newer kokoro API exposes a `Result` object with .audio, .tokens, .pred_dur, etc.
        audio = _as_numpy(result.audio)
        audio_chunks.append(audio)
        seg_dur = len(audio) / sr

        words.extend(_extract_words_from_result(result, sr, cursor))
        cursor += seg_dur

    wav = np.concatenate(audio_chunks) if audio_chunks else np.zeros(0, dtype=np.float32)
    return wav, sr, words


def _as_numpy(audio) -> np.ndarray:
    if isinstance(audio, torch.Tensor):
        return audio.detach().cpu().to(torch.float32).numpy()
    return np.asarray(audio, dtype=np.float32)


def _extract_words_from_result(result, sr: int, offset_s: float) -> list[Word]:
    """Collapse Kokoro's per-token timings into word-level Word objects.

    Kokoro exposes per-token predicted durations (in 'frames' of 600 samples
    at 24 kHz, i.e. 25 ms each). The Result object has `.tokens` (list of
    Token objects with .text and .pred_dur) — we accumulate durations and
    split on whitespace tokens to form word boundaries.
    """
    tokens = getattr(result, "tokens", None) or []
    if not tokens:
        return []

    FRAME_S = 600 / sr  # Kokoro frame = 600 samples at 24 kHz

    out: list[Word] = []
    cur_text: list[str] = []
    cur_start: float | None = None
    cur_end: float = 0.0
    t = offset_s

    for tok in tokens:
        text = getattr(tok, "text", "") or ""
        dur_frames = float(getattr(tok, "pred_dur", 0) or 0)
        dur_s = dur_frames * FRAME_S
        tok_start = t
        tok_end = t + dur_s
        t = tok_end

        if text.strip() == "":
            # whitespace / boundary token — flush current word
            if cur_text:
                out.append(Word("".join(cur_text), cur_start or tok_start, cur_end))
                cur_text = []
                cur_start = None
            continue

        if cur_start is None:
            cur_start = tok_start
        cur_text.append(text)
        cur_end = tok_end

    if cur_text:
        out.append(Word("".join(cur_text), cur_start or 0.0, cur_end))

    # Strip surrounding punctuation from word text but keep timing
    cleaned: list[Word] = []
    for w in out:
        s = re.sub(r"^[^\w']+|[^\w']+$", "", w.text)
        if s:
            cleaned.append(Word(s, w.start, w.end))
    return cleaned
```

- [ ] **Step 2: Smoke-test Kokoro synthesis**

Run:
```bash
.venv/bin/python -c "
from tts_kokoro import synthesize
wav, sr, words = synthesize('Hello world.', device='cpu')
print('sr=', sr, 'len=', len(wav), 'dur=', len(wav)/sr, 's')
for w in words: print(w)
"
```
Expected: prints `sr=24000`, ~0.7 s of audio, two `Word` objects ('Hello' and 'world') with monotonic times.

**If `tokens` attribute is missing from kokoro's Result:** the kokoro version installed differs. Run:
```bash
.venv/bin/python -c "from kokoro import KPipeline; p = KPipeline(lang_code='a'); r = next(iter(p('hello', voice='af_heart'))); print(dir(r))"
```
Read the attributes, then update `_extract_words_from_result` to match the actual API (look for `tokens`, `result.pred_dur`, or `ps`/`tps` fields). Older kokoro versions exposed `(gs, ps, audio)` tuples; newer versions expose a `Result` object.

- [ ] **Step 3: Commit**

```bash
git add tts_kokoro.py
git commit -m "Add Kokoro synthesis with native word alignment"
```

---

## Task 6: `tts_vibevoice.py` — VibeVoice-Realtime-0.5B synthesis

**Files:**
- Create: `tts_vibevoice.py`

- [ ] **Step 1: Read the repo's model card to determine loader API**

Run:
```bash
.venv/bin/python -c "
from huggingface_hub import hf_hub_download
p = hf_hub_download(repo_id='microsoft/VibeVoice-Realtime-0.5B', filename='README.md')
print(open(p).read()[:4000])
"
```
Read the output. Identify which of these patterns to use:
- (a) `AutoModel.from_pretrained(..., trust_remote_code=True)` + `AutoProcessor`
- (b) A custom inference class shipped in the repo (e.g., `VibeVoiceForConditionalGeneration` registered via `auto_map`)
- (c) A pipeline string like `"text-to-speech"`

- [ ] **Step 2: Write `tts_vibevoice.py` matching the API**

Below is the most likely shape — if step 1 reveals a different API, update accordingly. The repo uses HF Transformers with `trust_remote_code=True` and a custom processor/model:

```python
"""Microsoft VibeVoice-Realtime-0.5B TTS.

Loads the model via Transformers' AutoModel with trust_remote_code=True.
Returns raw audio (no alignment — alignment is done in align_mms.py).
"""

from __future__ import annotations

import numpy as np
import torch

REPO_ID = "microsoft/VibeVoice-Realtime-0.5B"

_MODEL = None
_PROCESSOR = None


def _ensure_loaded(device: str):
    global _MODEL, _PROCESSOR
    if _MODEL is not None:
        return
    from transformers import AutoModel, AutoProcessor
    _PROCESSOR = AutoProcessor.from_pretrained(REPO_ID, trust_remote_code=True)
    dtype = torch.float32 if device == "cpu" else torch.float16
    _MODEL = AutoModel.from_pretrained(
        REPO_ID,
        trust_remote_code=True,
        torch_dtype=dtype,
    ).to(device).eval()


def synthesize(text: str, device: str = "cpu") -> tuple[np.ndarray, int]:
    """Synthesize `text` and return (mono_wav_float32, sample_rate)."""
    _ensure_loaded(device)

    # The exact processor/generate signature comes from the repo's README.
    # Common pattern:
    inputs = _PROCESSOR(text=text, return_tensors="pt").to(device)
    with torch.inference_mode():
        out = _MODEL.generate(**inputs)

    # `out` is typically a dict-like with .audio (1-D float tensor) and .sample_rate (int)
    audio = out.audio if hasattr(out, "audio") else out["audio"]
    sr = int(out.sample_rate if hasattr(out, "sample_rate") else out["sample_rate"])

    wav = audio.detach().to(torch.float32).cpu().numpy().squeeze()
    return wav, sr
```

- [ ] **Step 3: Smoke-test VibeVoice synthesis on CPU first (avoid MPS surprises)**

Run:
```bash
.venv/bin/python -c "
import os; os.environ['PYTORCH_ENABLE_MPS_FALLBACK']='1'
from tts_vibevoice import synthesize
wav, sr = synthesize('Hello world, this is VibeVoice.', device='cpu')
import soundfile as sf
sf.write('out/vv_smoke.wav', wav, sr)
print('sr=', sr, 'dur=', len(wav)/sr, 's')
"
```
Expected: writes `out/vv_smoke.wav`. Play it: `afplay out/vv_smoke.wav`. Should hear intelligible speech.

**If the API call fails:** read the error trace and the model card from Step 1, fix the processor/generate signature (e.g., maybe it expects `script=text` or a list of `speaker_inputs`). Iterate until smoke test passes.

**If the repo is unavailable (404):** swap REPO_ID to `aoi-ot/VibeVoice-1.5B` and re-test. Note this changes the model and likely the call shape.

- [ ] **Step 4: Commit**

```bash
git add tts_vibevoice.py
git commit -m "Add VibeVoice-Realtime-0.5B synthesis"
```

---

## Task 7: `demo.py` — CLI orchestrator + end-to-end run

**Files:**
- Create: `demo.py`

- [ ] **Step 1: Write `demo.py`**

```python
"""End-to-end demo: synthesize one sentence with Kokoro and VibeVoice,
emit aligned word timings + SRT for both."""

from __future__ import annotations

# MUST be set before any torch import
import os
os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")

import argparse
import sys
from pathlib import Path

import soundfile as sf
import torch

from common import write_srt, print_alignment_table

OUT_DIR = Path(__file__).parent / "out"
DEFAULT_TEXT = "The quick brown fox jumps over the lazy dog near the riverbank at sunset."


def pick_device() -> str:
    if torch.backends.mps.is_available():
        return "mps"
    if torch.cuda.is_available():
        return "cuda"
    return "cpu"


def run_kokoro(text: str, device: str) -> None:
    print("\n[1/2] Kokoro synthesizing...")
    from tts_kokoro import synthesize as kokoro_synth
    wav, sr, words = kokoro_synth(text, device=device)
    wav_path = OUT_DIR / "kokoro.wav"
    srt_path = OUT_DIR / "kokoro.srt"
    sf.write(wav_path, wav, sr)
    write_srt(words, srt_path)
    print(f"  wrote {wav_path} ({len(wav) / sr:.2f}s @ {sr} Hz)")
    print(f"  wrote {srt_path}")
    print_alignment_table("Kokoro (native alignment)", words)


def run_vibevoice(text: str, device: str) -> None:
    print("\n[2/2] VibeVoice synthesizing...")
    from tts_vibevoice import synthesize as vv_synth
    wav, sr = vv_synth(text, device=device)
    wav_path = OUT_DIR / "vibevoice.wav"
    sf.write(wav_path, wav, sr)
    print(f"  wrote {wav_path} ({len(wav) / sr:.2f}s @ {sr} Hz)")

    print("       aligning with MMS_FA...")
    from align_mms import align
    words = align(wav, sr, text, device="cpu")  # MMS_FA on CPU is fast enough
    srt_path = OUT_DIR / "vibevoice.srt"
    write_srt(words, srt_path)
    print(f"  wrote {srt_path}")
    print_alignment_table("VibeVoice (MMS_FA forced alignment)", words)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("text", nargs="?", default=DEFAULT_TEXT, help="Sentence to synthesize")
    parser.add_argument("--device", default=None, help="cpu | mps | cuda (default: auto)")
    parser.add_argument("--skip-kokoro", action="store_true")
    parser.add_argument("--skip-vibevoice", action="store_true")
    args = parser.parse_args(argv)

    device = args.device or pick_device()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    print(f"Device: {device}")
    print(f"Text:   {args.text!r}")

    if not args.skip_kokoro:
        run_kokoro(args.text, device)
    if not args.skip_vibevoice:
        run_vibevoice(args.text, device)

    return 0


if __name__ == "__main__":
    sys.exit(main())
```

- [ ] **Step 2: Run end-to-end with default text**

Run: `.venv/bin/python demo.py`
Expected:
- `Device: mps`
- `[1/2] Kokoro synthesizing...` → writes `out/kokoro.wav` + `out/kokoro.srt` → prints word table
- `[2/2] VibeVoice synthesizing...` → writes `out/vibevoice.wav` + `out/vibevoice.srt` → prints word table
- Both tables show monotonic `start` ≤ `end`, total duration matches the WAV length to within ~50 ms.

- [ ] **Step 3: Auditory verification**

Run: `afplay out/kokoro.wav && afplay out/vibevoice.wav`
Expected: hear the same sentence in two different voices.

- [ ] **Step 4: Visual alignment check**

Open `out/kokoro.srt` and `out/vibevoice.srt` in a text editor. Each cue should be 1 word with reasonable timing (≥50 ms, ≤1 s per word for normal speech).

Optional: play either WAV in VLC with the matching SRT side-loaded to confirm sync.

- [ ] **Step 5: Commit**

```bash
git add demo.py
git commit -m "Add demo orchestrator and run end-to-end"
```

---

## Self-Review Notes

- **Spec coverage:** Every component in the spec (`tts_kokoro.py`, `tts_vibevoice.py`, `align_mms.py`, `demo.py`) has a task. The shared `Word` dataclass and SRT writer are in Task 3 (`common.py` — slight refinement vs the spec, which didn't explicitly name a `common.py` but did say "single Word dataclass shared"). Error handling for VibeVoice repo unavailability is covered in Task 6 Step 3.
- **No placeholders:** all code blocks are concrete. The one judgment call is Task 6's loader API — Step 1 explicitly reads the model card to resolve it before writing code.
- **Type consistency:** `Word(text, start, end)` is used identically across `align_mms.py`, `tts_kokoro.py`, and `common.py`. `synthesize` return types differ between modules (Kokoro returns 3-tuple incl. alignment, VibeVoice returns 2-tuple) but this is intentional and reflected in `demo.py`'s call sites.

---

**Plan complete.**
