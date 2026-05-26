"""Microsoft VibeVoice-Realtime-0.5B TTS.

Uses the official `vibevoice` package (cloned/pip-installed from
github.com/microsoft/VibeVoice). The realtime model requires a per-speaker
voice prompt (.pt file) shipped in the GitHub repo under
demo/voices/streaming_model/. We bundle `en-Carter_man.pt` at
./voices/streaming_model/en-Carter_man.pt.

Returns the raw audio waveform — alignment is recovered separately via
align_mms.py.
"""

from __future__ import annotations

import copy
from pathlib import Path

import numpy as np
import torch

REPO_ID = "microsoft/VibeVoice-Realtime-0.5B"
DEFAULT_VOICE_PT = Path(__file__).parent / "voices" / "streaming_model" / "en-Carter_man.pt"
SAMPLE_RATE = 24000

_MODEL = None
_PROCESSOR = None
_LOAD_KEY: tuple | None = None  # (device, attn_impl)


def _ensure_loaded(device: str):
    global _MODEL, _PROCESSOR, _LOAD_KEY

    if device == "mps":
        dtype = torch.float32        # MPS requires float32
        attn_impl = "sdpa"           # flash_attention_2 unsupported on MPS
    elif device == "cuda":
        dtype = torch.bfloat16
        attn_impl = "sdpa"           # use sdpa for portability; flash_attention_2 needs build deps
    else:
        dtype = torch.float32
        attn_impl = "sdpa"

    key = (device, attn_impl)
    if _MODEL is not None and _LOAD_KEY == key:
        return _MODEL, _PROCESSOR

    from vibevoice.modular.modeling_vibevoice_streaming_inference import (
        VibeVoiceStreamingForConditionalGenerationInference,
    )
    from vibevoice.processor.vibevoice_streaming_processor import (
        VibeVoiceStreamingProcessor,
    )

    _PROCESSOR = VibeVoiceStreamingProcessor.from_pretrained(REPO_ID)

    if device == "mps":
        _MODEL = VibeVoiceStreamingForConditionalGenerationInference.from_pretrained(
            REPO_ID,
            torch_dtype=dtype,
            attn_implementation=attn_impl,
            device_map=None,
        )
        _MODEL.to("mps")
    else:
        _MODEL = VibeVoiceStreamingForConditionalGenerationInference.from_pretrained(
            REPO_ID,
            torch_dtype=dtype,
            attn_implementation=attn_impl,
            device_map=device,
        )

    _MODEL.eval()
    _MODEL.set_ddpm_inference_steps(num_steps=5)
    _LOAD_KEY = key
    return _MODEL, _PROCESSOR


def _load_voice_prompt(path: Path, device: str):
    # The voice prompt is shipped in Microsoft's official VibeVoice GitHub repo and
    # contains transformers ModelOutput objects that torch's weights_only loader
    # rejects under torch 2.6+. We trust this file (vendored from upstream).
    return torch.load(path, map_location=device, weights_only=False)


def synthesize(
    text: str,
    voice_pt: Path | str | None = None,
    device: str = "cpu",
    cfg_scale: float = 1.5,
) -> tuple[np.ndarray, int]:
    """Synthesize `text` with VibeVoice-Realtime-0.5B.

    Args:
        text: text to speak.
        voice_pt: path to a cached-prompt .pt file. Defaults to en-Carter_man.pt.
        device: "cpu" | "mps" | "cuda".
        cfg_scale: classifier-free guidance scale (default 1.5).

    Returns:
        (waveform float32 numpy array, sample_rate=24000).
    """
    if voice_pt is None:
        voice_pt = DEFAULT_VOICE_PT
    voice_pt = Path(voice_pt)
    if not voice_pt.exists():
        raise FileNotFoundError(
            f"Voice prompt not found at {voice_pt}. Copy one from "
            "github.com/microsoft/VibeVoice/tree/main/demo/voices/streaming_model/"
        )

    model, processor = _ensure_loaded(device)

    # The realtime processor expects double-quote/single-quote normalization
    full_script = text.replace("’", "'").replace("“", '"').replace("”", '"')

    cached_prompt = _load_voice_prompt(voice_pt, device)

    inputs = processor.process_input_with_cached_prompt(
        text=full_script,
        cached_prompt=cached_prompt,
        padding=True,
        return_tensors="pt",
        return_attention_mask=True,
    )
    for k, v in inputs.items():
        if torch.is_tensor(v):
            inputs[k] = v.to(device)

    outputs = model.generate(
        **inputs,
        max_new_tokens=None,
        cfg_scale=cfg_scale,
        tokenizer=processor.tokenizer,
        generation_config={"do_sample": False},
        all_prefilled_outputs=copy.deepcopy(cached_prompt),
    )

    if not outputs.speech_outputs or outputs.speech_outputs[0] is None:
        raise RuntimeError("VibeVoice produced no audio output.")

    audio = outputs.speech_outputs[0]
    wav = audio.detach().to(torch.float32).cpu().numpy().squeeze()
    return wav, SAMPLE_RATE
