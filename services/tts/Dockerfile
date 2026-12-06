# psy-tts: Piper 1.9 + one Russian voice (ru_RU denis medium, CC0 dataset).
# Engine license: GPL-3.0-or-later (runs as a separate internal service).
FROM python:3.12-slim-bookworm

ARG PIPER_WHEEL=piper_tts-1.9.0-cp39-abi3-manylinux_2_17_x86_64.manylinux2014_x86_64.manylinux_2_28_x86_64.whl
ARG PIPER_WHEEL_URL=https://files.pythonhosted.org/packages/b0/f4/29ce80959f1eea5092316f9752cb954672b71d984df2c94b8fc26a0be685/${PIPER_WHEEL}
ARG PIPER_WHEEL_SHA256=4be8082097089185fcdc69b7b818413a0294522119d21e90dad511f6b7ab5dc9
ARG VOICE_BASE=https://huggingface.co/rhasspy/piper-voices/resolve/main/ru/ru_RU/denis/medium

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 \
    OMP_NUM_THREADS=4 TTS_MODEL=/models/ru_RU-denis-medium.onnx

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
# wheels/ may hold a pre-downloaded piper wheel (PyPI can be slow from the VPS); checked by sha256 either way.
COPY wheels/ /tmp/wheels/
RUN pip install -r requirements.txt \
 && W="/tmp/wheels/$PIPER_WHEEL" \
 && { [ -f "$W" ] || curl -fsSL --retry 3 --max-time 600 -o "$W" "$PIPER_WHEEL_URL"; } \
 && echo "$PIPER_WHEEL_SHA256  $W" | sha256sum -c - \
 && pip install --no-deps "$W" && rm -rf /tmp/wheels

RUN mkdir -p /models \
 && curl -fsSL --retry 3 --max-time 600 -o /models/ru_RU-denis-medium.onnx "$VOICE_BASE/ru_RU-denis-medium.onnx" \
 && curl -fsSL --retry 3 --max-time 600 -o /models/ru_RU-denis-medium.onnx.json "$VOICE_BASE/ru_RU-denis-medium.onnx.json" \
 && test "$(stat -c %s /models/ru_RU-denis-medium.onnx)" -gt 50000000

COPY app.py normalize.py ./
RUN useradd -r -u 10001 tts && chown -R tts /app
USER tts
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8080/health || exit 1
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8080", "--workers", "1"]
