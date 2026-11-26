"""Call-only quality gate for the existing authenticated Ears adapter."""
import math
import wave
from array import array


def quality(payload):
    segments = payload.get("segments")
    if not isinstance(segments, list) or not segments:
        text = (payload.get("text") or "").strip()
        return {"status": "accepted" if text else "no_speech", "text": text}
    parts = []
    low_quality = False
    metrics = []
    for segment in segments:
        scores = {k: segment[k] for k in ("no_speech_prob", "avg_logprob", "compression_ratio")
                  if isinstance(segment.get(k), (int, float)) and math.isfinite(segment[k])}
        metrics.append(scores)
        if scores.get("compression_ratio", 0) > 2.4:
            low_quality = True
            continue
        if scores.get("no_speech_prob", 0) > 0.6 and scores.get("avg_logprob", 0) < -1:
            continue
        text = segment.get("text") or ""
        if ("明镜与点点" in text or "明鏡與點點" in text) and scores.get("avg_logprob", 0) < -0.8:
            low_quality = True
            continue
        parts.append(text)
    text = "".join(parts).strip()
    return {"status": "accepted" if text else ("low_confidence" if low_quality else "no_speech"),
            "text": text, "segments_quality": metrics[:32]}


def transcribe_call(ears, wav):
    # Exclude digital silence and single-frame impulses before any cloud request.
    with wave.open(str(wav)) as audio:
        samples = array("h", audio.readframes(audio.getnframes()))
    active = sum(sum(x*x for x in samples[i:i+320]) > 320*8**2
                 for i in range(0, len(samples), 320))
    if active < 3:
        return {"status": "no_speech", "text": "", "active_ms": active*20}
    with open(wav, "rb") as file:
        response = ears._session.post(
            f"{ears.ASR_BASE}/audio/transcriptions",
            headers={"Authorization": f"Bearer {ears.GROQ_KEY}"},
            files={"file": ("a.wav", file, "audio/wav")},
            data={"model": ears.ASR_MODEL, "language": ears.ASR_LANG, "temperature": 0,
                  "response_format": "verbose_json", "prompt": "以下是普通话的日常对话，使用简体中文。"},
            proxies=ears._proxies, timeout=45)
    response.raise_for_status()
    return {**quality(response.json()), "active_ms": active*20}
