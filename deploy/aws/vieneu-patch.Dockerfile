# syntax=docker/dockerfile:1.7
# Fast ARM64 code + dependency patch for VieNeu TTS on top of the model-baked staging base image.
ARG VIENEU_BASE
FROM ${VIENEU_BASE}
USER root
COPY --chown=10001:10001 deploy/tts/requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir --require-hashes -r /app/requirements.txt && \
    pip uninstall -y orjson >/dev/null 2>&1 || true
COPY --chown=10001:10001 \
  deploy/tts/engine.py \
  deploy/tts/server.py \
  deploy/tts/speech_text.py \
  deploy/tts/voice_profile.py \
  deploy/tts/pronunciations.json \
  deploy/tts/install_models.py \
  deploy/tts/model-assets.json \
  /app/
USER 10001:10001
