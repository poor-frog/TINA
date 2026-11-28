# syntax=docker/dockerfile:1.7
# Fast ARM64 code patch for VieGem ASR on top of the model-baked staging base image.
ARG VIEGEM_BASE
FROM ${VIEGEM_BASE}
COPY deploy/transcription/http_worker.py \
     deploy/transcription/asr_audio.py \
     deploy/transcription/asr_assets.py \
     deploy/transcription/asr_telemetry.py \
     /app/
COPY deploy/transcription/viegem/server.py \
     deploy/transcription/viegem/engine.py \
     deploy/transcription/viegem/custom_words.txt \
     /app/viegem/
