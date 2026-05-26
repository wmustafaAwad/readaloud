"""End-to-end demo: synthesize one sentence with Kokoro and VibeVoice,
emit aligned word timings + SRT for both."""

from __future__ import annotations

# Must be set before any torch import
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
