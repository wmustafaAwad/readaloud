"""Pydantic request schemas for the TTS server.

`TTSStreamRequest` is the JSON body accepted by `POST /tts/stream` in
`server.app`; pydantic validates it before the endpoint runs, so out-of-range
values are rejected (HTTP 422) and never reach the engine.
"""

from __future__ import annotations

from pydantic import BaseModel, Field


class TTSStreamRequest(BaseModel):
    """Validated body of a streaming text-to-speech request.

    Attributes:
        text: Text to speak; at least 1 character (an empty string is
            rejected). Required.
        voice: Kokoro voice name, e.g. "af_heart". Not validated against a
            list here. Default "af_heart".
        model: Model identifier; the endpoint only supports "kokoro".
            Default "kokoro".
        sentence_delimiter: Characters that end a sentence, passed to the
            sentence splitter. Default ".".
        max_sentence_word_count: Word cap per sentence chunk; integer from 1
            to 500 inclusive. Default 50.
        num_initial_sentences: Integer from 1 to 20 inclusive. Default 3.
            Accepted and validated, but not read by the server code.
    """

    text: str = Field(..., min_length=1)
    voice: str = "af_heart"
    model: str = "kokoro"
    sentence_delimiter: str = "."
    max_sentence_word_count: int = Field(50, ge=1, le=500)
    num_initial_sentences: int = Field(3, ge=1, le=20)
