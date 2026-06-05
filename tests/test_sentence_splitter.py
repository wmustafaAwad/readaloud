"""In-token periods (decimals, version numbers) must NOT become sentence
boundaries.

If they did, the TTS pipeline would phonemize each fragment in isolation —
e.g. "2.0.0" would become three sentences ["...tag 2", "0", "0 (commit..."]
and Kokoro would read it as "two zero zero" with chopped audio that the
highlighter can't bind to the source-text "2.0.0" token. The fix: a sentence
ender only counts when it's followed by whitespace or end-of-string.

Run directly:   python tests/test_sentence_splitter.py
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

# Make the repo root importable without installing the project.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from server.sentence_splitter import split_sentences  # noqa: E402


class SplitSentencesTests(unittest.TestCase):
    def test_version_number_stays_in_one_sentence(self):
        text = "Pinned to git tag 2.0.0 (commit d0d2b03) of the repo."
        self.assertEqual(split_sentences(text), [text])

    def test_decimal_number_stays_in_one_sentence(self):
        text = "The wirelength weight starts at 0.001 and ramps up."
        self.assertEqual(split_sentences(text), [text])

    def test_real_sentence_boundaries_still_split(self):
        text = "Hello world. This is the next sentence. And one more!"
        self.assertEqual(
            split_sentences(text),
            ["Hello world.", "This is the next sentence.", "And one more!"],
        )

    def test_paragraph_with_inline_version_and_real_period(self):
        text = (
            "Every code excerpt is pinned to git tag 2.0.0 (commit d0d2b03, "
            "2019-12-15) of the repo. The next sentence starts here."
        )
        sentences = split_sentences(text)
        self.assertEqual(len(sentences), 2)
        self.assertIn("2.0.0", sentences[0])
        self.assertEqual(sentences[1], "The next sentence starts here.")

    def test_max_words_still_applies(self):
        text = "one two three four five six seven eight nine ten."
        self.assertEqual(
            split_sentences(text, max_words=3),
            ["one two three", "four five six", "seven eight nine", "ten."],
        )

    def test_dotted_abbreviation_pm_does_not_split(self):
        # "p.m." is a dotted initialism, not a sentence end. It must stay in the
        # same sentence as the following word so Kokoro reads "12:11 p.m.
        # Eastern" as one natural phrase (and the highlight tracks it cleanly).
        text = (
            "The Dow fell 373 points, or 0.7%, as of 12:11 p.m. Eastern. "
            "The Nasdaq slumped 2.6%."
        )
        sentences = split_sentences(text)
        self.assertEqual(len(sentences), 2)
        self.assertEqual(
            sentences[0],
            "The Dow fell 373 points, or 0.7%, as of 12:11 p.m. Eastern.",
        )
        self.assertEqual(sentences[1], "The Nasdaq slumped 2.6%.")

    def test_other_dotted_initialisms_do_not_split(self):
        for abbr in ["a.m.", "U.S.", "e.g.", "i.e."]:
            text = f"It happened at {abbr} today. Next sentence."
            sentences = split_sentences(text)
            self.assertEqual(
                len(sentences), 2,
                f"{abbr!r} should not split: got {sentences!r}",
            )
            self.assertIn(abbr, sentences[0])

    def test_capitalized_word_period_still_splits(self):
        # A normal word ending a sentence (single trailing letter+period, not a
        # dotted initialism) is a real boundary.
        text = "He went home. She stayed."
        self.assertEqual(split_sentences(text), ["He went home.", "She stayed."])


if __name__ == "__main__":
    unittest.main()
