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
