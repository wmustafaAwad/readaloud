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


if __name__ == "__main__":
    unittest.main()
