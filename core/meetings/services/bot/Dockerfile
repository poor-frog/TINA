# syntax=docker/dockerfile:1.7
# ==============================================================================
# @tina/bot — the v0.12 carved meetings WORKER (P7 ephemeral container).
#
# Boots from TINA_BOT_CONFIG (invocation.v1), joins a meeting via @tina/join over
# a @tina/remote-browser page, captures → @tina/{gmeet,mixed}-pipeline →
# @tina/transcribe-whisper, records via @tina/recording, then dies.
#
# Two stages, BOTH on `tina/meet-join-env:dev` (the published Playwright +
# humanized-X11 env, node 26, chromium prebaked in /ms-playwright):
#   • builder  — pnpm@11.7.0, install the whole v0.12 workspace, build @tina/bot
#                and its workspace deps (pnpm --filter @tina/bot... build).
#   • runtime  — same base, carry the built workspace tree + node_modules, add the
#                bot's own audio deps (pulseaudio/fluxbox), run node dist/index.js
#                under Xvfb/PulseAudio via the entrypoint.
#
# Building ON the env image keeps node ABI + the pnpm symlink farm valid across
# stages (same base layout), and reuses the browsers already in /ms-playwright
# (PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1) instead of re-fetching them.
#
# Build context = the v0.12 repo root (pnpm-workspace.yaml is there). Build with:
#   docker build -t tina/tina-bot:v012 -f meetings/services/bot/Dockerfile .
# ==============================================================================

# ------------------------------------------------------------------------------
# Stage 1: builder — install + build the workspace slice @tina/bot depends on.
# ------------------------------------------------------------------------------
FROM tina/meet-join-env:dev AS noise-builder
RUN apt-get update && apt-get install -y --no-install-recommends g++ pkg-config libwebrtc-audio-processing-dev=0.3.1-0ubuntu6 \
    && rm -rf /var/lib/apt/lists/*
COPY core/meetings/modules/voice-engine/native/webrtc_ns.cc /src/webrtc_ns.cc
RUN c++ -O2 -fPIC -shared /src/webrtc_ns.cc -o /opt/libtina_ns.so $(pkg-config --cflags --libs webrtc-audio-processing)

FROM tina/meet-join-env:dev AS builder

# Bound individual TypeScript builds and avoid concurrent workspace compilers on local WSL.
ENV NODE_OPTIONS=--max-old-space-size=2048

ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    # Browsers are already in the env image (/ms-playwright) — never re-download
    # them during `pnpm install` (playwright/remote-browser have a postinstall).
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    # onnxruntime-node (via @tina/mixed-pipeline) — skip the optional CUDA fetch;
    # the segmenter runs CPU and the smoke/gmeet path never loads it anyway.
    CI=1

# pnpm pinned to the workspace's packageManager (pnpm@11.7.0); Node 26 dropped corepack.
RUN npm install -g --no-audit --no-fund pnpm@11.7.0 && pnpm --version

WORKDIR /build

# Workspace manifests first (keeps `pnpm install` 100% cached across .ts edits).
# Copy only the package.json manifests needed by @tina/bot + browser-utils bricks;
# unrelated services (desktop, discord, meeting-api, agent, gateway, clients) are
# intentionally omitted so their changes never bust the bot build cache or ship in /app.
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json turbo.json ./
COPY core/meetings/modules/buffer/package.json core/meetings/modules/buffer/package.json
COPY core/meetings/modules/capture-codec/package.json core/meetings/modules/capture-codec/package.json
COPY core/meetings/modules/gmeet-capture/package.json core/meetings/modules/gmeet-capture/package.json
COPY core/meetings/modules/gmeet-pipeline/package.json core/meetings/modules/gmeet-pipeline/package.json
COPY core/meetings/modules/jitsi-capture/package.json core/meetings/modules/jitsi-capture/package.json
COPY core/meetings/modules/join/package.json core/meetings/modules/join/package.json
COPY core/meetings/modules/mixed-capture-core/package.json core/meetings/modules/mixed-capture-core/package.json
COPY core/meetings/modules/mixed-pipeline/package.json core/meetings/modules/mixed-pipeline/package.json
COPY core/meetings/modules/record-chunker/package.json core/meetings/modules/record-chunker/package.json
COPY core/meetings/modules/recording/package.json core/meetings/modules/recording/package.json
COPY core/meetings/modules/remote-browser/package.json core/meetings/modules/remote-browser/package.json
COPY core/meetings/modules/teams-capture/package.json core/meetings/modules/teams-capture/package.json
COPY core/meetings/modules/whisper/package.json core/meetings/modules/whisper/package.json
COPY core/meetings/modules/zoom-capture/package.json core/meetings/modules/zoom-capture/package.json
COPY core/meetings/services/bot/package.json core/meetings/services/bot/package.json

# Install ONLY the @tina/bot dependency graph + the 7 page-side capture bricks.
# allowBuilds in pnpm-workspace.yaml lets esbuild/onnxruntime-node/sharp/protobufjs
# run their native postinstall; the playwright postinstall no-ops (SKIP flag above).
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile=false --prefer-offline \
      --filter "@tina/bot..." \
      --filter "@tina/capture-codec" \
      --filter "@tina/gmeet-capture" \
      --filter "@tina/mixed-capture-core" \
      --filter "@tina/record-chunker" \
      --filter "@tina/jitsi-capture" \
      --filter "@tina/teams-capture" \
      --filter "@tina/zoom-capture"

# Bake the mixed-lane diarization model (onnx-community/pyannote-segmentation-3.0)
# BEFORE copying TS sources so .ts edits never re-run or re-copy the HF cache layer.
# Uses sharing=locked to avoid concurrent cache-mount copy races, and isolates only
# the best-effort cache syncs so fatal non-zero exits from warm-hf-cache.mjs still fail the build.
ENV TINA_HF_CACHE=/opt/hf-cache
COPY core/meetings/services/bot/warm-hf-cache.mjs core/meetings/services/bot/warm-hf-cache.mjs
RUN --mount=type=cache,id=tina-bot-hf,target=/tmp/hf-cache-store,sharing=locked \
    set -eu; \
    mkdir -p /opt/hf-cache; \
    cp -a /tmp/hf-cache-store/. /opt/hf-cache/ 2>/dev/null || true; \
    (cd /build && node core/meetings/services/bot/warm-hf-cache.mjs); \
    cp -a /opt/hf-cache/. /tmp/hf-cache-store/ 2>/dev/null || true

# Now copy only the meetings contracts + 14 TypeScript modules + bot service (merging
# cleanly with the installed workspace node_modules because .dockerignore excludes node_modules).
# Python/C++ voice-engine is intentionally excluded here so Python edits never bust the
# TypeScript builder stage or duplicate dead source trees into /app.
COPY core/meetings/contracts ./core/meetings/contracts
COPY core/meetings/modules/buffer ./core/meetings/modules/buffer
COPY core/meetings/modules/capture-codec ./core/meetings/modules/capture-codec
COPY core/meetings/modules/gmeet-capture ./core/meetings/modules/gmeet-capture
COPY core/meetings/modules/gmeet-pipeline ./core/meetings/modules/gmeet-pipeline
COPY core/meetings/modules/jitsi-capture ./core/meetings/modules/jitsi-capture
COPY core/meetings/modules/join ./core/meetings/modules/join
COPY core/meetings/modules/mixed-capture-core ./core/meetings/modules/mixed-capture-core
COPY core/meetings/modules/mixed-pipeline ./core/meetings/modules/mixed-pipeline
COPY core/meetings/modules/record-chunker ./core/meetings/modules/record-chunker
COPY core/meetings/modules/recording ./core/meetings/modules/recording
COPY core/meetings/modules/remote-browser ./core/meetings/modules/remote-browser
COPY core/meetings/modules/teams-capture ./core/meetings/modules/teams-capture
COPY core/meetings/modules/whisper ./core/meetings/modules/whisper
COPY core/meetings/modules/zoom-capture ./core/meetings/modules/zoom-capture
COPY core/meetings/services/bot ./core/meetings/services/bot

# Build the page-side capture bricks FIRST. These are NOT bot dependencies
# (gate:isolation — they are a BROWSER bundle, not a Node import), so the
# `@tina/bot...` selector below does NOT pull them. The bot's own `build` script
# runs build-browser-utils.mjs, which esbuild-bundles these bricks' dist into
# window.TinaBrowserUtils (the global capture-bridge.ts injects via addInitScript) —
# so their dist/ must already exist when the bot build runs.
RUN pnpm --workspace-concurrency=1 --filter "@tina/capture-codec" --filter "@tina/gmeet-capture" --filter "@tina/mixed-capture-core" --filter "@tina/record-chunker" --filter "@tina/jitsi-capture" --filter "@tina/teams-capture" --filter "@tina/zoom-capture" run build

# Build @tina/bot and everything it depends on (the `...` selector pulls the deps;
# pnpm runs them in topological order, each package's own `build` = tsc → dist/).
# The bot's build = `tsc && node build-browser-utils.mjs`, so this also emits the
# capture bundle dist/browser-utils.global.js (the bricks above are now built).
RUN pnpm --workspace-concurrency=1 --filter "@tina/bot..." run build

# Sanity: the entry the runtime will exec + the capture bundle must exist after the build.
RUN test -f /build/core/meetings/services/bot/dist/index.js \
    && echo "[builder] @tina/bot dist/index.js present" \
    && test -s /build/core/meetings/services/bot/dist/browser-utils.global.js \
    && echo "[builder] capture bundle browser-utils.global.js present ($(wc -c < /build/core/meetings/services/bot/dist/browser-utils.global.js) bytes)"

# ------------------------------------------------------------------------------
# Stage 2: runtime — the ephemeral worker. Same env base; add the bot's own audio
# deps; carry the built workspace tree (incl. node_modules symlink farm) intact.
# ------------------------------------------------------------------------------
FROM tina/meet-join-env:dev AS runtime

# The bot's OWN runtime deps NOT in the meet-join env: PulseAudio (the speak/TTS
# + capture audio chain), fluxbox (a WM for the X11 session), and the aws CLI —
# the authenticated-bot session store (@tina/remote-browser session-store.ts)
# shells out to `aws s3` to restore the signed-in profile before launch and write
# it back on clean teardown; without the binary every authenticated spawn fails
# at session-restore. The Playwright + humanized-X11 stack (xvfb·xdotool·xclip·
# x11vnc·websockify) comes from the base.
# noble (#1011) dropped `awscli` from the archive — `apt-get install awscli` has no
# installation candidate there, which broke this image the moment the base moved. AWS's
# own v2 installer is the supported path on 24.04; it is the same binary the session
# store shells out to, so nothing above this line changes.
RUN export DEBIAN_FRONTEND=noninteractive \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
       python3-venv \
       libwebrtc-audio-processing1=0.3.1-0ubuntu6 \
       pulseaudio \
       fluxbox \
       socat \
       ca-certificates \
       curl \
       unzip \
    && rm -rf /var/lib/apt/lists/*
# Keep apt cached when the AWS download CDN drops a connection.
RUN curl -fSL --continue-at - --retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 20 \
        "https://awscli.amazonaws.com/awscli-exe-linux-$(uname -m).zip" -o /tmp/awscliv2.zip \
    && unzip -q /tmp/awscliv2.zip -d /tmp \
    && /tmp/aws/install \
    && rm -rf /tmp/aws /tmp/awscliv2.zip \
    && aws --version

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    DISPLAY=:99 \
    NODE_ENV=production \
    TINA_BOT_SCREEN=720p

# One lightweight native KWS runtime per bot; assets are mounted read-only at spawn.
# Placed BEFORE TINA_IMAGE_VERSION and /app COPY so changing the git SHA or editing TS
# files NEVER invalidates the ~383 MB Python venv (onnxruntime/numpy/sherpa-onnx).
# BuildKit pip cache mount adds 0 bytes to the image and avoids PyPI re-downloads when
# voice-engine Python sources change.
COPY core/meetings/modules/voice-engine /opt/voice-engine-src
RUN --mount=type=cache,id=tina-bot-pip,target=/root/.cache/pip \
    python3 -m venv /opt/tina-voice \
    && /opt/tina-voice/bin/pip install /opt/voice-engine-src \
    && rm -rf /opt/voice-engine-src
COPY --from=noise-builder /opt/libtina_ns.so /opt/tina-voice/lib/libtina_ns.so

# The baked HF model cache (mixed-lane pyannote segmentation), carried from the
# builder. Placed before /app COPY so TS rebuilds don't rewrite model layers.
COPY --from=builder /opt/hf-cache /opt/hf-cache
ENV TINA_HF_CACHE=/opt/hf-cache
# License hygiene: the baked weights are onnx-community/pyannote-segmentation-3.0
# (MIT). MIT requires the copyright + permission notice travel with the software,
# so ship it next to the cache. Recorded in repo THIRD_PARTY_LICENSES.md + the
# per-release SPDX SBOM (scripts/sbom.mjs); model weights sit outside gate:licenses.
COPY licenses/onnx-community-pyannote-segmentation-3.0.LICENSE.txt /opt/hf-cache/LICENSE.pyannote-segmentation-3.0

WORKDIR /app

# Carry the built bot workspace slice (sources, dist/, and the pnpm node_modules
# symlink farm). Same base ⇒ the workspace symlinks (node_modules/@tina/* →
# ../../meetings/modules/*) and the .pnpm hardlink store stay valid; no install
# in runtime. The bot is run from its package dir so its relative schema-path
# (src→../../../contracts/invocation.v1) and pnpm-linked deps resolve.
COPY --from=builder /build /app

# The page-side capture bundle, at the EXACT path capture-bridge.ts injects via
# addInitScript: BROWSER_UTILS_PATH = '/app/browser-utils.global.js'. It is already
# in the tree above (meetings/services/bot/dist/), but the bot resolves it from
# /app, so place it there explicitly so window.TinaBrowserUtils is present on every
# page navigation (the gmeet per-channel + mixed-lane capture wiring depends on it).
COPY --from=builder /build/core/meetings/services/bot/dist/browser-utils.global.js /app/browser-utils.global.js

# Entrypoint: bring up Xvfb + PulseAudio (the env the browser/capture/speak path
# expects), then run the worker. Boot → validate config → launch browser → join.
COPY core/meetings/services/bot/entrypoint.sh /app/entrypoint.sh
RUN sed -i 's/\r$//' /app/entrypoint.sh && chmod +x /app/entrypoint.sh

# Which build this is. Kept at the VERY BOTTOM so passing a new --build-arg
# TINA_IMAGE_VERSION=$(git rev-parse --short HEAD) creates only a metadata ENV
# layer and never busts /opt/tina-voice, /opt/hf-cache, or /app layers above.
ARG TINA_IMAGE_VERSION=unknown
ENV TINA_IMAGE_VERSION=${TINA_IMAGE_VERSION}

# noVNC (browser view) — present in the env base; harmless if unused.
EXPOSE 6080

ENTRYPOINT ["/app/entrypoint.sh"]
