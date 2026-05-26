"""Pydantic schemas for the TTS server."""

from __future__ import annotations

from pydantic import BaseModel, Field


class TTSStreamRequest(BaseModel):
    text: str = Field(..., min_length=1)
    voice: str = "af_heart"
    model: str = "kokoro"
    sentence_delimiter: str = "."
    max_sentence_word_count: int = Field(50, ge=1, le=500)
    num_initial_sentences: int = Field(3, ge=1, le=20)
