"""psy-tts: small internal text-to-speech service (Piper, one Russian voice).

Runs only inside the docker network of n8n (no public port).
  GET    /health          -> {"ok": true, ...}  (no token)
  POST   /synthesize      -> audio bytes (mp3 or ogg/opus), token required
                             with "store": true -> JSON {file_token, ...}; bytes kept in memory
  GET    /files/{token}   -> stored audio (token required; short TTL)
  DELETE /files/{token}   -> drop stored audio
Why "store": uploads from the VPS to Telegram go through a Cloudflare proxy that stalls
after ~16 KB, so Telegram itself downloads the file by a one-time URL (served by n8n).
Concurrency is 1: a second request waits for the lock (up to TTS_QUEUE_WAIT_SEC)
and then gets 429, so the VPS never runs two synthesis jobs at once.
"""
from __future__ import annotations

import hmac
import secrets
import io
import logging
import os
import subprocess
import threading
import time
import wave

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

from normalize import normalize, split_chunks

log = logging.getLogger("psy-tts")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

TOKEN = os.environ.get("TTS_TOKEN", "")
MODEL_PATH = os.environ.get("TTS_MODEL", "/models/ru_RU-denis-medium.onnx")
VOICE_ID = os.environ.get("TTS_VOICE_ID", "piper:ru_RU-denis-medium")
MODEL_VERSION = os.environ.get("TTS_MODEL_VERSION", "piper-1.9.0/denis-medium/norm-v1")
MAX_CHARS = int(os.environ.get("TTS_MAX_CHARS", "6000"))
QUEUE_WAIT = float(os.environ.get("TTS_QUEUE_WAIT_SEC", "90"))
MP3_BITRATE = os.environ.get("TTS_MP3_BITRATE", "48k")
OGG_BITRATE = os.environ.get("TTS_OGG_BITRATE", "32k")
IDLE_UNLOAD_SEC = float(os.environ.get("TTS_IDLE_UNLOAD_SEC", "900"))
STORE_TTL_SEC = float(os.environ.get("TTS_STORE_TTL_SEC", "900"))
STORE_MAX_FILES = int(os.environ.get("TTS_STORE_MAX_FILES", "8"))
STORE_MAX_FETCHES = int(os.environ.get("TTS_STORE_MAX_FETCHES", "3"))   # per file token
FILES_RATE_PER_MIN = int(os.environ.get("TTS_FILES_RATE_PER_MIN", "30"))  # all /files GETs, hits and misses

_lock = threading.Lock()
_voice = None
_last_used = 0.0
_stats = {"ok": 0, "fail": 0, "busy": 0}
_store: dict[str, tuple[bytes, str, float]] = {}
_store_lock = threading.Lock()
_fetches: dict[str, int] = {}
_rate: list[float] = []
TOKEN_RE_LEN = 32

app = FastAPI(title="psy-tts", docs_url=None, redoc_url=None, openapi_url=None)


class SynthIn(BaseModel):
    text: str
    format: str = "mp3"  # mp3 | ogg
    store: bool = False


def store_put(audio: bytes, mime: str) -> str:
    now = time.time()
    tok = secrets.token_hex(TOKEN_RE_LEN // 2)
    with _store_lock:
        for k in [k for k, v in _store.items() if v[2] < now]:
            _store.pop(k, None)
        while len(_store) >= STORE_MAX_FILES:
            oldest = min(_store, key=lambda k: _store[k][2])
            _store.pop(oldest, None)
        _store[tok] = (audio, mime, now + STORE_TTL_SEC)
    return tok


def rate_ok() -> bool:
    """Global sliding-window limit for /files (the public n8n endpoint proxies here)."""
    now = time.time()
    with _store_lock:
        while _rate and _rate[0] < now - 60:
            _rate.pop(0)
        if len(_rate) >= FILES_RATE_PER_MIN:
            return False
        _rate.append(now)
        return True


def store_get(tok: str, count: bool = False):
    with _store_lock:
        v = _store.get(tok)
        if not v or v[2] < time.time():
            _store.pop(tok, None)
            _fetches.pop(tok, None)
            return None
        if count:
            n = _fetches.get(tok, 0) + 1
            if n > STORE_MAX_FETCHES:
                _store.pop(tok, None)
                _fetches.pop(tok, None)
                return None
            _fetches[tok] = n
        return v


def check_token(authorization: str | None, x_tts_token: str | None) -> None:
    if not TOKEN:
        raise HTTPException(503, "token not configured")
    got = ""
    if authorization and authorization.lower().startswith("bearer "):
        got = authorization[7:].strip()
    elif x_tts_token:
        got = x_tts_token.strip()
    if not got or not hmac.compare_digest(got.encode(), TOKEN.encode()):
        raise HTTPException(401, "bad token")


def _load_voice():
    global _voice
    if _voice is None:
        from piper_tts import PiperVoice  # imported lazily: tests do not need onnxruntime

        t0 = time.time()
        _voice = PiperVoice.load(MODEL_PATH, config_path=MODEL_PATH + ".json", use_cuda=False)
        log.info("voice loaded in %.1fs", time.time() - t0)
    return _voice


def _idle_unloader():
    global _voice
    while True:
        time.sleep(60)
        if _voice is not None and time.time() - _last_used > IDLE_UNLOAD_SEC:
            if _lock.acquire(blocking=False):
                try:
                    _voice = None
                    log.info("voice unloaded after idle")
                finally:
                    _lock.release()


def synth_wav(text: str) -> tuple[bytes, float]:
    """Synthesize normalized text to a mono 16-bit WAV. Returns (wav_bytes, seconds)."""
    import numpy as np
    from piper_tts import SynthesisConfig

    voice = _load_voice()
    cfg = SynthesisConfig(
        normalize_audio=True, length_scale=1.0, noise_scale=0.5, noise_w_scale=0.333
    )
    rate = voice.config.sample_rate
    pause = np.zeros(int(rate * 0.25), dtype=np.float32)
    pieces = []
    for chunk in split_chunks(text):
        for ac in voice.synthesize(chunk, syn_config=cfg):
            rate = ac.sample_rate
            pieces.append(ac.audio_float_array)
        pieces.append(pause)
    if not pieces:
        raise ValueError("empty audio")
    audio = np.concatenate(pieces)
    pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2").tobytes()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return buf.getvalue(), len(audio) / float(rate)


def encode(wav: bytes, fmt: str) -> tuple[bytes, str]:
    if fmt == "ogg":
        args = ["-c:a", "libopus", "-b:a", OGG_BITRATE, "-vbr", "on", "-application", "voip",
                "-ar", "48000", "-ac", "1", "-f", "ogg"]
        mime = "audio/ogg"
    else:
        args = ["-c:a", "libmp3lame", "-b:a", MP3_BITRATE, "-ac", "1", "-f", "mp3"]
        mime = "audio/mpeg"
    p = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", "pipe:0", *args, "pipe:1"],
        input=wav, capture_output=True, timeout=120,
    )
    if p.returncode != 0 or not p.stdout:
        raise RuntimeError("ffmpeg failed: " + p.stderr.decode(errors="replace")[:300])
    return p.stdout, mime


@app.get("/health")
def health():
    return {
        "ok": True,
        "voice": VOICE_ID,
        "model_version": MODEL_VERSION,
        "model_present": os.path.exists(MODEL_PATH),
        "loaded": _voice is not None,
        "busy": _lock.locked(),
        "stored": len(_store),
        "stats": _stats,
    }


@app.post("/synthesize")
def synthesize(
    body: SynthIn,
    authorization: str | None = Header(default=None),
    x_tts_token: str | None = Header(default=None),
):
    global _last_used
    check_token(authorization, x_tts_token)
    fmt = (body.format or "mp3").lower()
    if fmt not in ("mp3", "ogg"):
        raise HTTPException(400, "format must be mp3 or ogg")
    text = normalize(body.text)
    if not text:
        raise HTTPException(400, "empty text")
    if len(text) > MAX_CHARS:
        raise HTTPException(413, f"text too long (> {MAX_CHARS})")
    if not _lock.acquire(timeout=QUEUE_WAIT):
        _stats["busy"] += 1
        raise HTTPException(429, "busy")
    t0 = time.time()
    try:
        wav, seconds = synth_wav(text)
        audio, mime = encode(wav, fmt)
        _stats["ok"] += 1
    except HTTPException:
        raise
    except Exception as e:  # noqa: BLE001
        _stats["fail"] += 1
        log.exception("synthesis failed")
        raise HTTPException(500, f"synthesis failed: {type(e).__name__}")
    finally:
        _last_used = time.time()
        _lock.release()
    took = time.time() - t0
    log.info("synth ok chars=%d audio=%.1fs took=%.1fs bytes=%d fmt=%s",
             len(text), seconds, took, len(audio), fmt)
    if body.store:
        tok = store_put(audio, mime)
        ext = "ogg" if fmt == "ogg" else "mp3"
        return {"ok": True, "file_token": tok, "file_name": f"{tok}.{ext}", "mime": mime,
                "duration_s": round(seconds, 1), "synth_s": round(took, 1), "bytes": len(audio),
                "voice": VOICE_ID, "model_version": MODEL_VERSION}
    return Response(
        content=audio,
        media_type=mime,
        headers={
            "X-Duration-Sec": f"{seconds:.1f}",
            "X-Synth-Sec": f"{took:.1f}",
            "X-Voice": VOICE_ID,
            "X-Model-Version": MODEL_VERSION,
        },
    )


def _clean_token(tok: str) -> str:
    t = tok.split(".", 1)[0].lower()
    if len(t) != TOKEN_RE_LEN or any(ch not in "0123456789abcdef" for ch in t):
        raise HTTPException(404, "not found")
    return t


@app.get("/files/{tok}")
def get_file(tok: str, authorization: str | None = Header(default=None),
             x_tts_token: str | None = Header(default=None)):
    check_token(authorization, x_tts_token)
    if not rate_ok():
        raise HTTPException(429, "slow down")
    v = store_get(_clean_token(tok), count=True)
    if not v:
        raise HTTPException(404, "not found")
    return Response(content=v[0], media_type=v[1])


@app.delete("/files/{tok}")
def delete_file(tok: str, authorization: str | None = Header(default=None),
                x_tts_token: str | None = Header(default=None)):
    check_token(authorization, x_tts_token)
    with _store_lock:
        t = _clean_token(tok)
        found = _store.pop(t, None) is not None
        _fetches.pop(t, None)
    return {"ok": True, "deleted": found}


@app.on_event("startup")
def _startup():
    threading.Thread(target=_idle_unloader, daemon=True).start()
