"""Split free-form text into sentences honoring a delimiter and max word count."""

from __future__ import annotations

import re

ALWAYS_ENDERS = "!?"

# A dotted initialism: two or more "letter." groups in a row — p.m., a.m.,
# U.S., e.g., i.e., Ph.D. (matches "h.D."). A period ending such a run is part
# of the abbreviation, NOT a sentence boundary, so the fragment must stay glued
# to the word that follows it. \b before each letter prevents matching the
# trailing "n." of an ordinary word like "Eastern." (no boundary before "n").
_ABBREV_TAIL = re.compile(r"(?:\b[A-Za-z]\.){2,}$")


def split_sentences(
    text: str,
    delimiter: str = ".",
    max_words: int = 50,
) -> list[str]:
    """Split `text` into sentence-sized chunks.

    1. End a sentence at any character in `delimiter` or `ALWAYS_ENDERS` ONLY
       when that character is followed by whitespace or end-of-string. This
       keeps in-token periods together — e.g. "2.0.0", file names and decimal
       numbers do NOT become sentence boundaries (otherwise the TTS pipeline
       phonemizes each fragment in isolation, mangling pronunciation and
       breaking the highlighter's word↔audio mapping).
    2. A period that ends a dotted initialism (p.m., a.m., U.S., e.g., i.e.)
       is treated as part of the abbreviation, not a sentence end — the
       fragment is re-joined with the following one so "12:11 p.m. Eastern"
       reads as a single natural phrase.
    3. If a sentence exceeds `max_words`, hard-split on word boundary so
       no chunk exceeds the cap.
    4. Whitespace between sentences is stripped; the ender is retained on
       the trailing sentence so TTS prosody is natural.
    """
    if not text.strip():
        return []

    enders = re.escape("".join(set(delimiter + ALWAYS_ENDERS)))
    # Split on whitespace immediately following an ender. The lookbehind keeps
    # the ender attached to the preceding fragment.
    pattern = re.compile(rf"(?<=[{enders}])\s+")
    fragments = [s for s in pattern.split(text.strip()) if s]

    # Re-join fragments whose split point was inside a dotted abbreviation.
    merged: list[str] = []
    for frag in fragments:
        if merged and _ABBREV_TAIL.search(merged[-1]):
            merged[-1] = merged[-1] + " " + frag
        else:
            merged.append(frag)

    out: list[str] = []
    for s in merged:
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
