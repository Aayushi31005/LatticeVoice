"""Groq Whisper transcription with project-aware vocabulary bias."""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.request

from ..planning.providers import ProviderError


def vocabulary_prompt(files: dict[str, str]) -> str:
    names = ", ".join(list(files.keys())[:35])
    return (f"Code project files: {names}. Programming terms: async, JSON, C++, regex, SQL, API. "
            "English and Hinglish code-switching; example: iss function ko debug karo.")[:750]


def transcribe(audio: bytes, mime_type: str, files: dict[str, str]) -> dict:
    api_key = os.getenv("GROQ_API_KEY", "").strip()
    if not api_key:
        return {"status": "key_not_set", "transcript": "", "unclear": False}
    if not audio or len(audio) > 10 * 1024 * 1024:
        raise ProviderError("Audio must be non-empty and under 10 MB.")
    boundary = "----LatticeVoice" + os.urandom(12).hex()
    extension = {"audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "mp4", "audio/mpeg": "mp3"}.get(mime_type, "webm")
    filename = f"voice.{extension}"
    fields = [("model", os.getenv("STT_MODEL", "whisper-large-v3")),
              ("response_format", "verbose_json"), ("temperature", "0"),
              ("prompt", vocabulary_prompt(files))]
    body = bytearray()
    for name, value in fields:
        body.extend(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n".encode())
    body.extend(f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: {mime_type}\r\n\r\n".encode())
    body.extend(audio); body.extend(f"\r\n--{boundary}--\r\n".encode())
    request = urllib.request.Request("https://api.groq.com/openai/v1/audio/transcriptions", data=bytes(body),
                                     headers={"Authorization": f"Bearer {api_key}",
                                              "Content-Type": f"multipart/form-data; boundary={boundary}"}, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=45) as response:
            result = json.loads(response.read())
    except urllib.error.HTTPError as exc:
        detail = exc.read(4096).decode("utf-8", "replace")
        raise ProviderError(f"Speech provider returned HTTP {exc.code}: {detail[:500]}") from exc
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
        raise ProviderError(f"Speech transcription failed: {exc}") from exc
    transcript = str(result.get("text", "")).strip()
    segments = result.get("segments") or []
    no_speech = max((float(s.get("no_speech_prob", 0)) for s in segments), default=float(result.get("no_speech_prob", 0) or 0))
    logprob = min((float(s.get("avg_logprob", 0)) for s in segments), default=float(result.get("avg_logprob", 0) or 0))
    unclear = not transcript or no_speech >= float(os.getenv("STT_NO_SPEECH_THRESHOLD", "0.6")) or logprob < float(os.getenv("STT_LOGPROB_THRESHOLD", "-1.0"))
    return {"status": "ready", "transcript": transcript, "unclear": unclear,
            "reason": "Low speech confidence" if unclear else None,
            "confidence": {"no_speech_prob": no_speech, "avg_logprob": logprob}}
