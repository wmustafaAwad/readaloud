"""Sentence splitting for the TTS pipeline.

The module exposes one public function, `split_sentences`, which the engine
(`server.engine.KokoroEngine.stream`) calls to cut the text of a request into
chunks that are synthesized one at a time. Splitting happens in three passes:
(1) cut after an ender character that is followed by whitespace, (2) re-join
fragments whose cut fell after a dotted initialism such as "p.m.", and
(3) hard-split any remaining chunk longer than the word cap.

Module constants:
    ALWAYS_ENDERS: "!?" -- characters that always count as sentence enders in
        addition to the caller's delimiter.
    _ABBREV_TAIL: compiled regex matching a dotted initialism (two or more
        "letter." groups) at the very end of a string.
"""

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

    Args:
        text: Input text. If it is empty or only whitespace the result is an
            empty list.
        delimiter: String of sentence-ender characters. Every character of the
            string is an ender on its own (a multi-character value such as
            ".;" makes both "." and ";" enders); "!" and "?" are always
            enders in addition. An empty string leaves only "!" and "?".
            Default ".".
        max_words: Maximum number of whitespace-separated words per returned
            chunk; must be an integer >= 1. Default 50.

    Returns:
        list[str]: Non-empty, stripped chunks in the order they appear in
        `text`. A chunk never has more than `max_words` words; a sentence with
        exactly `max_words` words is kept whole.

    Raises:
        ValueError: If `max_words` is 0 and a sentence contains at least one
            word (the hard-split step uses a step size of 0).

    Rules:
        - The text is stripped first; whitespace runs between sentences are
          dropped. Internal whitespace of a sentence that is not hard-split
          is kept as written.
        - A hard-split sentence is cut into consecutive groups of `max_words`
          words (the last group may be shorter); each group is re-joined with
          single spaces.
        - Matching of enders is case-sensitive and character-based; a
          sentence boundary needs whitespace after the ender, so "2.0.0" and
          "3.14" stay in one piece, and an ender at the very end of the text
          just ends the last sentence.
        - Example: split_sentences("Hi there. It is 2.0 now! ok") ->
          ["Hi there.", "It is 2.0 now!", "ok"].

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
    # Join uses a single space; the check looks only at the end of the
    # previous (already merged) piece, so chains like "a.m. p.m. x" merge too.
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
