"""Split free-form text into sentences honoring a delimiter and max word count."""

from __future__ import annotations

import re

ALWAYS_ENDERS = "!?"


def split_sentences(
    text: str,
    delimiter: str = ".",
    max_words: int = 50,
) -> list[str]:
    """Split `text` into sentence-sized chunks.

    1. End a sentence at any character in `delimiter` or `ALWAYS_ENDERS`.
    2. If a sentence exceeds `max_words`, hard-split on word boundary so
       no chunk exceeds the cap.
    3. Whitespace between sentences is stripped; punctuation is retained
       on the trailing sentence so TTS prosody is natural.
    """
    if not text.strip():
        return []

    enders = re.escape("".join(set(delimiter + ALWAYS_ENDERS)))
    pattern = re.compile(rf"([^{enders}]+[{enders}]+)")

    raw = pattern.findall(text)
    tail = pattern.sub("", text).strip()
    if tail:
        raw.append(tail)

    out: list[str] = []
    for s in raw:
        s = s.strip()
        if not s:
            continue
        words = s.split()
        if len(words) <= max_words:
            out.append(s)
        else:
            for i in range(0, len(words), max_words):
                out.append(" ".join(words[i:i + max_words]))
    return out
