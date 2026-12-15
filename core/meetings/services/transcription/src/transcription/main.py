"""
TINA OpenAI-Compatible Transcription Service
Implements OpenAI Whisper API format for seamless integration with TINA
"""
import os
import io
import hmac
import math
import time
import logging
import asyncio
import json
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from typing import Optional, List, Dict, Any, Tuple
import numpy as np
import soundfile as sf
from fastapi import FastAPI, File, UploadFile, Form, HTTPException, Depends, Request
from fastapi.responses import JSONResponse
from fastapi.security import APIKeyHeader
import uvicorn
try:
    from faster_whisper import WhisperModel
except ImportError:  # Allows autonomous unit tests without native CTranslate2 installed
    WhisperModel = None  # type: ignore[assignment,misc]
# faster-whisper uses CTranslate2 internally (no PyTorch needed)

# Logging
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
logger = logging.getLogger(__name__)

# Configuration
WORKER_ID = os.getenv("WORKER_ID", "1")
MODEL_SIZE = os.getenv("MODEL_SIZE", "large-v3-turbo")

# Device detection: Use environment variable or default to cuda for GPU containers
# CTranslate2 (used by faster-whisper) will automatically detect and use CUDA if available
# Normalized once here so every later `DEVICE == "..."` comparison in this file (health check,
# CPU thread setup, the concurrency default below) sees a clean value regardless of stray
# whitespace or casing (e.g. "CUDA", " cpu ") in the operator-set env var.
DEVICE = os.getenv("DEVICE", "cuda").strip().lower()

# Compute type optimization: Use INT8 for optimal VRAM efficiency
# Research shows: large-v3-turbo + INT8 = ~2.1 GB VRAM (validated)
# Provides 50-60% VRAM reduction with minimal accuracy loss (~1-2% WER increase)
COMPUTE_TYPE_ENV = os.getenv("COMPUTE_TYPE", "").strip().lower()
if COMPUTE_TYPE_ENV:
    COMPUTE_TYPE = COMPUTE_TYPE_ENV
else:
    # Default to INT8 for both GPU and CPU (optimal balance of speed, memory, and accuracy)
    COMPUTE_TYPE = "int8"

# CPU threads configuration (for CPU mode optimization)
CPU_THREADS = int(os.getenv("CPU_THREADS", "0"))  # 0 = auto-detect

# Quality / decoding parameters (optional)
def _env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name, None)
    if raw is None:
        return default
    return raw.strip().lower() in ("1", "true", "yes", "y", "on")

def _env_int(name: str, default: int) -> int:
    raw = os.getenv(name, None)
    if raw is None or raw.strip() == "":
        return default
    try:
        return int(raw)
    except ValueError:
        logger.warning(f"Invalid int env {name}={raw!r}, using default {default}")
        return default

def _env_float(name: str, default: float) -> float:
    raw = os.getenv(name, None)
    if raw is None or raw.strip() == "":
        return default
    try:
        return float(raw)
    except ValueError:
        logger.warning(f"Invalid float env {name}={raw!r}, using default {default}")
        return default

# Transcription defaults (can be overridden via env)
BEAM_SIZE = _env_int("BEAM_SIZE", 5)
BEST_OF = _env_int("BEST_OF", 5)
COMPRESSION_RATIO_THRESHOLD = _env_float("COMPRESSION_RATIO_THRESHOLD", 1.8)
LOG_PROB_THRESHOLD = _env_float("LOG_PROB_THRESHOLD", -1.0)
NO_SPEECH_THRESHOLD = _env_float("NO_SPEECH_THRESHOLD", 0.6)
CONDITION_ON_PREVIOUS_TEXT = _env_bool("CONDITION_ON_PREVIOUS_TEXT", False)
PROMPT_RESET_ON_TEMPERATURE = _env_float("PROMPT_RESET_ON_TEMPERATURE", 0.3)
REPETITION_PENALTY = _env_float("REPETITION_PENALTY", 1.1)
NO_REPEAT_NGRAM_SIZE = _env_int("NO_REPEAT_NGRAM_SIZE", 3)

# VAD parameters
VAD_FILTER = _env_bool("VAD_FILTER", True)
VAD_FILTER_THRESHOLD = _env_float("VAD_FILTER_THRESHOLD", 0.5)
VAD_MIN_SILENCE_DURATION_MS = _env_int("VAD_MIN_SILENCE_DURATION_MS", 160)
VAD_MAX_SPEECH_DURATION_S = _env_float("VAD_MAX_SPEECH_DURATION_S", 15.0)  # max segment length before forced split

# Temperature fallback chain
USE_TEMPERATURE_FALLBACK = _env_bool("USE_TEMPERATURE_FALLBACK", False)
TEMPERATURE_FALLBACK_CHAIN = [0.0, 0.2, 0.4, 0.6, 0.8, 1.0]

def _looks_like_silence(segments: List[Dict[str, Any]]) -> bool:
    """Heuristic: treat as silence if all segments look like no-speech."""
    if not segments:
        return True
    for s in segments:
        if not (
            float(s.get("no_speech_prob", 0.0)) > NO_SPEECH_THRESHOLD
            and float(s.get("avg_logprob", 0.0)) < LOG_PROB_THRESHOLD
        ):
            return False
    return True

def _looks_like_hallucination(segments: List[Dict[str, Any]]) -> bool:
    """Heuristic: reject segments that look like hallucinations / low-confidence."""
    for s in segments:
        if float(s.get("compression_ratio", 0.0)) > COMPRESSION_RATIO_THRESHOLD:
            return True
        if float(s.get("avg_logprob", 0.0)) < LOG_PROB_THRESHOLD:
            return True
    return False

# API Token Authentication
API_TOKEN = os.getenv("API_TOKEN", "").strip()
API_KEY_HEADER = APIKeyHeader(name="X-API-Key", auto_error=False)
MAX_UPLOAD_BYTES = _env_int("MAX_UPLOAD_BYTES", 25 * 1024 * 1024)
MAX_AUDIO_DURATION_S = _env_float("MAX_AUDIO_DURATION_S", 600.0)
TARGET_SAMPLE_RATE = 16000
_UPLOAD_CHUNK_BYTES = 64 * 1024

_TINA_ENV = os.getenv("TINA_ENV", "development").strip().lower()
_PUBLIC_DOCS = _TINA_ENV != "production"


async def verify_api_token(
    request: Request,
    api_key: Optional[str] = Depends(API_KEY_HEADER)
) -> bool:
    """Verify API token - supports both X-API-Key and Authorization Bearer"""
    if not API_TOKEN:
        if _TINA_ENV == "production":
            logger.error("API_TOKEN is empty in production — rejecting request (fail-closed)")
            raise HTTPException(status_code=503, detail="Transcription service authentication is misconfigured")
        # In non-production, allow unauthenticated local/dev traffic (backward compatibility)
        logger.warning("API_TOKEN not configured - allowing all requests")
        return True

    # Constant-time comparison for X-API-Key header
    if api_key and hmac.compare_digest(api_key, API_TOKEN):
        return True

    # Constant-time comparison for Authorization Bearer header
    auth_header = request.headers.get("Authorization", "")
    if auth_header.startswith("Bearer "):
        token = auth_header[7:].strip()
        if token and hmac.compare_digest(token, API_TOKEN):
            return True

    logger.warning(f"Invalid or missing API token - X-API-Key: {api_key is not None}, Authorization: {bool(auth_header)}")
    raise HTTPException(
        status_code=401,
        detail="Invalid or missing API token"
    )


app = FastAPI(
    title="TINA Transcription Service",
    description="OpenAI Whisper API compatible transcription service",
    version="1.0.0",
    docs_url="/docs" if _PUBLIC_DOCS else None,
    redoc_url="/redoc" if _PUBLIC_DOCS else None,
    openapi_url="/openapi.json" if _PUBLIC_DOCS else None,
)

# Global model instance
model: Optional[WhisperModel] = None

# Load management: Global concurrency limit and bounded queue
# These settings control how many transcription requests can be processed concurrently.
# CTranslate2 serializes ops per device, so concurrent requests queue on it.
# RTX 4090 benchmarks (2026-03-08): 20 concurrent handles fine, latency ~3s worst case - that
# number is GPU-specific. On CPU each admitted job only gets 1/Nth of the cores, so the same
# 20 means every job runs proportionally slower, none finish in bounded time, the semaphore
# never releases, and every request after that 503s forever (2026-08-13 CPU deadlock incident).
# Default is therefore device-aware; an operator-set env var always wins over the default.
# MAX_ACTIVE_REQUESTS is the preferred name; MAX_CONCURRENT_TRANSCRIPTIONS is kept for compatibility.
def _default_max_concurrent(device: str) -> int:
    """Only an explicit "cuda" gets the RTX-4090-benchmarked 20; everything else (cpu, auto, mps,
    or any other faster-whisper device string) gets the small CPU-safe cap. Inverted on purpose:
    faster-whisper's "auto" resolves to whatever CTranslate2 finds at runtime - which can be CPU -
    so it must not silently inherit the GPU default just because it isn't the literal "cpu". 2
    lets a couple of requests overlap without each one starving for cores on a typical (8-16
    core) CPU box - tune via MAX_ACTIVE_REQUESTS if your hardware differs."""
    return 20 if device == "cuda" else 2


MAX_CONCURRENT_TRANSCRIPTIONS = _env_int(
    "MAX_ACTIVE_REQUESTS", _env_int("MAX_CONCURRENT_TRANSCRIPTIONS", _default_max_concurrent(DEVICE))
)
MAX_QUEUE_SIZE = _env_int("MAX_QUEUE_SIZE", 10)  # Max requests waiting in queue

# Backpressure strategy:
# - If FAIL_FAST_WHEN_BUSY=true, we do NOT wait in a queue; we immediately return 503 so callers
#   callers can keep buffering and submit a newer/larger window later.
FAIL_FAST_WHEN_BUSY = _env_bool("FAIL_FAST_WHEN_BUSY", True)
BUSY_RETRY_AFTER_S = _env_int("BUSY_RETRY_AFTER_S", 1)
REALTIME_RESERVED_SLOTS = _env_int("REALTIME_RESERVED_SLOTS", 1)

# Bound on the ENTIRE per-request transcription work - all temperature-fallback attempts
# together (see the for-loop below), not each attempt individually. The semaphore permit for a
# request is only released in the handler's `finally`, which only runs once this awaited work
# returns - so work that never returns (pathological input, a hang inside
# CTranslate2/faster-whisper, thread contention under load) would hold its permit forever
# regardless of how small MAX_CONCURRENT_TRANSCRIPTIONS is. This is a backstop independent of the
# concurrency default above.
#
# What this DOES guarantee: the semaphore permit is always reclaimed within TRANSCRIPTION_TIMEOUT_S.
# What it does NOT guarantee: asyncio.wait_for only cancels the await - concurrent.futures.Future
# .cancel() is a no-op once a thread has started, so the underlying thread keeps running the real
# call to completion (or forever) and keeps occupying its transcription_executor slot. A reclaimed
# permit is only useful because that executor is sized with headroom over MAX_CONCURRENT_TRANSCRIPTIONS
# (see below) - without that headroom the next admitted request just queues behind the zombie
# thread and reclaiming the permit buys nothing. A genuinely hung native call still burns one
# thread and its CPU core for good; actually killing it would need subprocess isolation, which is
# deliberately out of scope here - this is a mitigation, not a hard kill switch.
#
# This is a HANG BACKSTOP, not a latency governor. Its only job is to guarantee the semaphore
# permit above is eventually reclaimed when model.transcribe() itself never returns; it is not
# meant to bound how long a legitimate transcription is allowed to run, and should fire rarely or
# never in normal operation. Do NOT align it under the bot's own 30s per-attempt
# AbortController (core/meetings/modules/whisper/src/transcription-client.ts:241-242): a bound
# below real worst-case work turns every full-size chunk into a guaranteed 504, which is a worse
# outage than the hang this backstop exists to catch. The client abandoning an attempt at 30s and
# the server going on to burn time on it anyway is accepted waste - the alternative (this timeout
# cutting off a transcription that was legitimately about to finish correctly) is worse.
#
# Measured 2026-08-13 on the reference CPU deployment this default is sized for (12-core NAS,
# DEVICE=cpu, COMPUTE_TYPE=int8, MODEL_SIZE=large-v3-turbo, MAX_ACTIVE_REQUESTS=2,
# CPU_THREADS=6, single request, zero contention): a ~30s audio chunk - the gmeet lane's
# maxBufferDuration hard cap, i.e. the largest chunk this service is ever handed - took 28.5-29.0s
# of wall clock per attempt (two runs: total=29.047187s http=200 and total=28.509628s http=200;
# faster-whisper's own log for the second run: "completed in 28.51s - Duration: 29.95s"). That is
# ~0.95x realtime: this CPU/model combination cannot keep pace with a live meeting no matter how
# concurrency is tuned, and a single legitimate attempt already sits close to 29s - a 25s bound
# would 504 every full-size chunk on exactly the deployment this fix targets. 120s leaves ~4x
# margin over that measured per-attempt time. Do not re-tighten this from guesswork; re-measure on
# the target hardware first. Note this bound covers the WHOLE request, not one attempt - with
# USE_TEMPERATURE_FALLBACK enabled, up to 6 attempts share this one budget, not 120s each; raise
# TRANSCRIPTION_TIMEOUT_S accordingly on CPU deployments that also enable temperature fallback.
TRANSCRIPTION_TIMEOUT_S = _env_float("TRANSCRIPTION_TIMEOUT_S", 120.0)

# Semaphore to limit concurrent transcriptions (protects GPU/CPU from overload)
transcription_semaphore = asyncio.Semaphore(MAX_CONCURRENT_TRANSCRIPTIONS)

# Thread pool for running blocking transcription calls. Sized ONE THREAD LARGER than the
# semaphore on purpose: TRANSCRIPTION_TIMEOUT_S above can only reclaim the semaphore permit, not
# the thread a timed-out call is still running in (see that comment) - a same-sized pool would let
# a freshly-admitted request find every thread busy (N-1 live requests + 1 zombie) and queue
# behind the zombie, making the reclaimed permit useless. +1 covers exactly one in-flight zombie,
# which is what a single timed-out request produces. If more than one request times out at once,
# later ones still queue behind the earlier zombies - that residual ceiling is accepted, not
# solved, here (see the comment above).
transcription_executor = ThreadPoolExecutor(max_workers=MAX_CONCURRENT_TRANSCRIPTIONS + 1)

# Queue to track waiting requests (for 429/503 responses when full)
# We use a simple counter since FastAPI doesn't have a built-in queue
waiting_requests = 0
waiting_requests_lock = asyncio.Lock()

# Active in-flight counters per tier for admission decisions.
active_realtime_requests = 0
active_deferred_requests = 0
admitted_realtime_requests = 0
admitted_deferred_requests = 0
active_requests_lock = asyncio.Lock()


def _normalize_transcription_tier(raw: Optional[str]) -> str:
    tier = (raw or "realtime").strip().lower()
    return tier if tier in ("realtime", "deferred") else "realtime"


def _deferred_capacity_available(active_rt: int, active_df: int) -> bool:
    deferred_limit = max(0, MAX_CONCURRENT_TRANSCRIPTIONS - REALTIME_RESERVED_SLOTS)
    total_active = active_rt + active_df
    return deferred_limit > 0 and active_df < deferred_limit and total_active < MAX_CONCURRENT_TRANSCRIPTIONS


def _normalize_language(raw: Optional[str]) -> Optional[str]:
    """Normalize Whisper language hints: treat empty/'auto'/'unknown' as auto-detect (None),
    and collapse BCP-47 region tags ('vi-VN', 'en_US') to their ISO-639 primary subtag."""
    if raw is None:
        return None
    cleaned = raw.strip().lower().replace("_", "-")
    if not cleaned or cleaned in ("auto", "unknown"):
        return None
    if "-" in cleaned:
        cleaned = cleaned.split("-", 1)[0]
    if not cleaned or not cleaned.isascii() or not cleaned.isalpha() or len(cleaned) > 20:
        raise HTTPException(status_code=400, detail=f"Invalid language parameter: {raw!r}")
    return cleaned


def _parse_float_form(name: str, raw: Optional[str], default: float, *, min_value: float, max_value: Optional[float] = None) -> float:
    if raw is None or raw.strip() == "":
        return default
    try:
        val = float(raw)
    except ValueError:
        raise HTTPException(status_code=400, detail=f"Invalid numeric parameter {name}: {raw!r}")
    if not math.isfinite(val) or val < min_value or (max_value is not None and val > max_value):
        raise HTTPException(status_code=400, detail=f"Out-of-range parameter {name}: {raw!r}")
    return val


def _parse_int_form(name: str, raw: Optional[str], default: int, *, min_value: int, max_value: Optional[int] = None) -> int:
    if raw is None or raw.strip() == "":
        return default
    try:
        val = int(raw)
    except ValueError:
        raise HTTPException(status_code=400, detail=f"Invalid integer parameter {name}: {raw!r}")
    if val < min_value or (max_value is not None and val > max_value):
        raise HTTPException(status_code=400, detail=f"Out-of-range parameter {name}: {raw!r}")
    return val


async def _read_upload_bounded(file: UploadFile, max_bytes: int) -> bytes:
    """Read multipart audio upload in bounded chunks to prevent unbounded memory growth."""
    chunks: List[bytes] = []
    total = 0
    while True:
        chunk = await file.read(_UPLOAD_CHUNK_BYTES)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(
                status_code=413,
                detail=f"Audio upload exceeds maximum allowed size of {max_bytes} bytes",
            )
        chunks.append(chunk)
    return b"".join(chunks)


def _resample_to_16k(audio: np.ndarray, orig_sr: int, target_sr: int = TARGET_SAMPLE_RATE) -> np.ndarray:
    """Anti-aliased resample of 1D float32 mono PCM to 16 kHz for faster-whisper."""
    if orig_sr <= 0:
        raise ValueError(f"Invalid sample rate: {orig_sr}")
    if orig_sr == target_sr or audio.size == 0:
        return np.ascontiguousarray(audio, dtype=np.float32)
    filtered = audio.astype(np.float64, copy=False)
    # Apply a zero-dependency windowed-sinc low-pass filter before decimation so energy above
    # target Nyquist (e.g. 8-24 kHz at 48 kHz) does not fold back into the speech band.
    if orig_sr > target_sr and filtered.shape[0] >= 31:
        cutoff = 0.45 * (target_sr / orig_sr)
        taps = 31
        half = taps // 2
        n = np.arange(-half, half + 1, dtype=np.float64)
        kernel = np.sinc(2.0 * cutoff * n) * np.hamming(taps)
        kernel /= np.sum(kernel)
        filtered = np.convolve(filtered, kernel, mode="same")
    target_len = max(1, int(round(filtered.shape[0] * target_sr / orig_sr)))
    if filtered.shape[0] == 1:
        return np.full(target_len, float(filtered[0]), dtype=np.float32)
    x_old = np.linspace(0.0, 1.0, num=filtered.shape[0], dtype=np.float64)
    x_new = np.linspace(0.0, 1.0, num=target_len, dtype=np.float64)
    return np.ascontiguousarray(np.interp(x_new, x_old, filtered).astype(np.float32))


def _decode_audio_sync(audio_bytes: bytes, timeout_s: float = 60.0) -> Tuple[np.ndarray, int]:
    """Decode audio bytes off the event loop (soundfile fast-path, ffmpeg fallback with guaranteed
    temp cleanup), downmix to mono, sanitize non-finite samples, and resample to 16 kHz float32."""
    audio_io = io.BytesIO(audio_bytes)
    try:
        audio_array, sample_rate = sf.read(audio_io, dtype=np.float32)
        logger.info(f"Worker {WORKER_ID} decoded audio - shape: {audio_array.shape}, sample_rate: {sample_rate}")
    except Exception as e:
        logger.warning(f"Worker {WORKER_ID} soundfile failed ({e}), trying ffmpeg fallback")
        tmp_in_path: Optional[str] = None
        tmp_out_path: Optional[str] = None
        try:
            with tempfile.NamedTemporaryFile(suffix=".input", delete=False) as tmp_in:
                tmp_in.write(audio_bytes)
                tmp_in_path = tmp_in.name
            tmp_out_path = f"{tmp_in_path}.wav"
            ffmpeg_timeout = max(1.0, min(60.0, timeout_s))
            result = subprocess.run(
                ["ffmpeg", "-y", "-i", tmp_in_path, "-ar", str(TARGET_SAMPLE_RATE), "-ac", "1", "-f", "wav", tmp_out_path],
                capture_output=True,
                timeout=ffmpeg_timeout,
            )
            if result.returncode != 0:
                raise RuntimeError(f"ffmpeg failed: {result.stderr.decode(errors='replace')[:500]}")
            audio_array, sample_rate = sf.read(tmp_out_path, dtype=np.float32)
            logger.info(f"Worker {WORKER_ID} decoded via ffmpeg - shape: {audio_array.shape}, sample_rate: {sample_rate}")
        except FileNotFoundError:
            logger.error(f"Worker {WORKER_ID} ffmpeg not installed - cannot decode non-WAV formats")
            raise HTTPException(
                status_code=400,
                detail=f"Failed to decode audio file: {e}. Install ffmpeg for webm/opus support.",
            )
        except HTTPException:
            raise
        except Exception as e2:
            logger.error(f"Worker {WORKER_ID} ffmpeg fallback also failed: {e2}")
            raise HTTPException(status_code=400, detail=f"Failed to decode audio file: {e2}")
        finally:
            for p in (tmp_in_path, tmp_out_path):
                if p:
                    try:
                        os.unlink(p)
                    except OSError:
                        pass

    audio_array = np.atleast_1d(np.asarray(audio_array, dtype=np.float32))
    if audio_array.ndim > 1:
        audio_array = np.mean(audio_array, axis=1)
        logger.info(f"Worker {WORKER_ID} converted to mono - shape: {audio_array.shape}")

    if not np.all(np.isfinite(audio_array)):
        audio_array = np.nan_to_num(audio_array, nan=0.0, posinf=1.0, neginf=-1.0)

    if sample_rate != TARGET_SAMPLE_RATE:
        audio_array = _resample_to_16k(audio_array, sample_rate, TARGET_SAMPLE_RATE)
        logger.info(f"Worker {WORKER_ID} resampled audio {sample_rate}Hz -> {TARGET_SAMPLE_RATE}Hz - shape: {audio_array.shape}")
        sample_rate = TARGET_SAMPLE_RATE

    if MAX_AUDIO_DURATION_S > 0 and (audio_array.shape[0] / TARGET_SAMPLE_RATE) > MAX_AUDIO_DURATION_S:
        raise HTTPException(
            status_code=413,
            detail=f"Decoded audio exceeds maximum allowed duration of {MAX_AUDIO_DURATION_S:.1f}s",
        )

    return np.ascontiguousarray(audio_array, dtype=np.float32), sample_rate


def _info_language(info_obj: Any, fallback: Optional[str]) -> str:
    lang = getattr(info_obj, "language", None) if info_obj is not None else None
    if isinstance(lang, str) and lang.strip():
        return lang.strip()
    return fallback or "unknown"


def _is_cpu_unsafe_model_size(model_size: str) -> bool:
    """True for the "medium"/"large" model family, which deploy/transcription/docker-compose.cpu.yml
    already documents as unfit for a CPU worker: `medium` sheds load with 503 "Service busy" (a
    fresh self-host on a modest VM gets NO transcript) and large-v3-turbo (this service's default
    MODEL_SIZE) measures ~0.95x realtime on CPU - see the TRANSCRIPTION_TIMEOUT_S comment above.
    That compose file's own default is `small`, witnessed to keep pace on 4-6 vCPU.

    Prefix match, not substring: `distil-large-v3` does NOT start with "large" or "medium" - it's a
    distilled model built specifically to be faster, and nothing measured here says otherwise, so
    it must not be flagged alongside the family it was distilled from."""
    size = model_size.strip().lower()
    return size.startswith("medium") or size.startswith("large")


@app.on_event("startup")
async def startup_event():
    """Initialize Whisper model on startup"""
    global model
    logger.info(f"Worker {WORKER_ID} starting up...")
    logger.info(f"Device: {DEVICE}, Model: {MODEL_SIZE}, Compute: {COMPUTE_TYPE}")
    if DEVICE == "cpu" and _is_cpu_unsafe_model_size(MODEL_SIZE):
        logger.warning(
            f"Worker {WORKER_ID} running {MODEL_SIZE} on CPU - the medium/large model family "
            "is known not to keep pace with real-time meeting audio on CPU regardless of "
            "concurrency tuning (medium sheds load with 503 'Service busy'; large-v3-turbo "
            "measured ~0.95x realtime - a ~30s chunk takes ~29s to transcribe), and the "
            "client's 30s abort will fire on full-size chunks. Use a smaller MODEL_SIZE "
            "(e.g. small) or a GPU device for realtime workloads."
        )
    logger.info(
        "Quality params - "
        f"beam_size={BEAM_SIZE}, best_of={BEST_OF}, "
        f"cond_prev_text={CONDITION_ON_PREVIOUS_TEXT}, "
        f"compression_ratio_threshold={COMPRESSION_RATIO_THRESHOLD}, "
        f"log_prob_threshold={LOG_PROB_THRESHOLD}, "
        f"no_speech_threshold={NO_SPEECH_THRESHOLD}, "
        f"vad_filter={VAD_FILTER}, "
        f"repetition_penalty={REPETITION_PENALTY}, "
        f"no_repeat_ngram_size={NO_REPEAT_NGRAM_SIZE}"
    )
    
    try:
        # Build model initialization parameters
        model_kwargs = {
            "model_size_or_path": MODEL_SIZE,
            "device": DEVICE,
            "compute_type": COMPUTE_TYPE,
            "download_root": "/app/models"
        }
        
        # Add CPU threads for CPU mode (optimization from research)
        if DEVICE == "cpu" and CPU_THREADS > 0:
            model_kwargs["cpu_threads"] = CPU_THREADS
            logger.info(f"Worker {WORKER_ID} using {CPU_THREADS} CPU threads")
        
        if WhisperModel is None:
            raise RuntimeError("faster_whisper is not installed")
        model = WhisperModel(**model_kwargs)
        logger.info(f"Worker {WORKER_ID} ready - Model loaded successfully")
    except Exception as e:
        logger.error(f"Failed to load model: {e}")
        raise


@app.get("/health")
async def health_check():
    """Health check endpoint for load balancer"""
    health_status = {
        "status": "healthy" if model is not None else "unhealthy",
        "worker_id": WORKER_ID,
        "timestamp": datetime.utcnow().isoformat(),
        "model": MODEL_SIZE,
        "device": DEVICE,
        "gpu_available": DEVICE == "cuda",
    }
    
    if DEVICE == "cuda":
        # CTranslate2 (via faster-whisper) handles GPU automatically
        health_status["compute_type"] = COMPUTE_TYPE
    
    if model is None:
        return JSONResponse(content=health_status, status_code=503)
    
    return health_status


@app.post("/v1/audio/transcriptions")
async def transcribe_audio(
    request: Request,
    file: UploadFile = File(...),
    requested_model: str = Form(..., alias="model"),
    temperature: str = Form("0"),
    language: Optional[str] = Form(None),
    prompt: Optional[str] = Form(None),
    response_format: str = Form("verbose_json"),
    timestamp_granularities: str = Form("segment"),
    max_speech_duration_s: Optional[str] = Form(None),
    min_silence_duration_ms: Optional[str] = Form(None),
    transcription_tier_form: Optional[str] = Form(None, alias="transcription_tier"),
    task: str = Form("transcribe"),
    _: bool = Depends(verify_api_token)
):
    """
    OpenAI Whisper API compatible transcription endpoint
    
    Required by TINA's RemoteTranscriber:
    - Accepts multipart/form-data with audio file
    - Returns verbose_json format with segments
    - Includes timing, language, and segment details
    
    Load management:
    - Limits concurrent transcriptions to prevent GPU/CPU overload
    - Returns 429/503 when queue is full to signal backpressure
    """
    if not requested_model:
        raise HTTPException(status_code=400, detail="Model parameter is required")
    if model is None:
        raise HTTPException(status_code=503, detail="Transcription model is not loaded")

    # Validate parameters and read upload with a strict byte bound BEFORE acquiring a semaphore slot.
    normalized_language = _normalize_language(language)
    requested_temp = _parse_float_form("temperature", temperature, 0.0, min_value=0.0, max_value=2.0)
    req_max_speech = _parse_float_form("max_speech_duration_s", max_speech_duration_s, VAD_MAX_SPEECH_DURATION_S, min_value=0.1)
    req_min_silence = _parse_int_form("min_silence_duration_ms", min_silence_duration_ms, VAD_MIN_SILENCE_DURATION_MS, min_value=0)
    audio_bytes = await _read_upload_bounded(file, MAX_UPLOAD_BYTES)
    if not audio_bytes:
        raise HTTPException(status_code=400, detail="Audio file is empty")

    global waiting_requests, active_realtime_requests, active_deferred_requests
    global admitted_realtime_requests, admitted_deferred_requests

    tier_from_header = request.headers.get("X-Transcription-Tier")
    transcription_tier = _normalize_transcription_tier(transcription_tier_form or tier_from_header)

    semaphore_acquired = False
    waiting_counted = False
    active_counted = False
    tier_admitted = False

    # Atomic admission control: track admitted realtime & deferred counts under one consistent
    # lock order (waiting_requests_lock -> active_requests_lock) so transitions never gap and
    # concurrent deferred arrivals cannot TOCTOU-steal realtime-reserved slots.
    async with waiting_requests_lock:
        async with active_requests_lock:
            total_admitted = admitted_realtime_requests + admitted_deferred_requests

            if transcription_tier == "deferred":
                if not _deferred_capacity_available(admitted_realtime_requests, admitted_deferred_requests):
                    raise HTTPException(
                        status_code=503,
                        detail="Deferred tier is out of capacity. Please retry later.",
                        headers={"Retry-After": str(max(1, BUSY_RETRY_AFTER_S))},
                    )
            # Fail-fast mode: reject immediately once every execution slot is already claimed.
            if FAIL_FAST_WHEN_BUSY and (
                transcription_semaphore.locked()
                or total_admitted >= MAX_CONCURRENT_TRANSCRIPTIONS
            ):
                raise HTTPException(
                    status_code=503,
                    detail="Service busy. Please retry later.",
                    headers={"Retry-After": str(max(1, BUSY_RETRY_AFTER_S))},
                )
            if waiting_requests >= MAX_QUEUE_SIZE:
                logger.warning(
                    f"Worker {WORKER_ID} queue full ({waiting_requests}/{MAX_QUEUE_SIZE}). "
                    f"Rejecting request with 503."
                )
                raise HTTPException(
                    status_code=503,
                    detail="Service temporarily overloaded. Please retry later.",
                    headers={"Retry-After": str(max(1, BUSY_RETRY_AFTER_S))}
                )
            waiting_requests += 1
            waiting_counted = True
            if transcription_tier == "deferred":
                admitted_deferred_requests += 1
            else:
                admitted_realtime_requests += 1
            tier_admitted = True

    try:
        # Acquire semaphore (blocks if MAX_CONCURRENT_TRANSCRIPTIONS is reached)
        await transcription_semaphore.acquire()
        semaphore_acquired = True

        # Atomic waiting -> active handoff using the same lock ordering as admission.
        async with waiting_requests_lock:
            async with active_requests_lock:
                if waiting_counted:
                    waiting_requests -= 1
                    waiting_counted = False
                if transcription_tier == "deferred":
                    active_deferred_requests += 1
                else:
                    active_realtime_requests += 1
                active_counted = True

        start_time = time.time()
        logger.info(
            f"Worker {WORKER_ID} received transcription request - "
            f"tier={transcription_tier}, filename: {file.filename}, content_type: {file.content_type}, "
            f"bytes={len(audio_bytes)}"
        )

        # Transcribe (with optional temperature fallback) — decode + inference share the single
        # TRANSCRIPTION_TIMEOUT_S hang backstop so a stalled ffmpeg decode cannot outlive it.
        loop = asyncio.get_running_loop()
        temps = TEMPERATURE_FALLBACK_CHAIN if USE_TEMPERATURE_FALLBACK else [requested_temp]
        want_word_timestamps = "word" in timestamp_granularities

        best: Optional[Tuple[str, str, float, float, List[Dict[str, Any]]]] = None
        first_info = None
        first_segments: List[Dict[str, Any]] = []
        empty_audio = False

        async def _decode_and_transcribe() -> None:
            # TRANSCRIPTION_TIMEOUT_S bounds ONE call to this coroutine (decode + every
            # temperature-fallback attempt in `temps` together), not each attempt individually.
            nonlocal best, first_info, first_segments, empty_audio
            audio_array, _sample_rate = await loop.run_in_executor(
                transcription_executor, _decode_audio_sync, audio_bytes, TRANSCRIPTION_TIMEOUT_S
            )
            if audio_array.size == 0:
                empty_audio = True
                return

            logger.info(
                f"Worker {WORKER_ID} starting transcription - requested_temp: {requested_temp}, "
                f"temps: {temps}, language: {normalized_language}, task: {task}, vad_filter: {VAD_FILTER}, "
                f"max_speech={req_max_speech}s, min_silence={req_min_silence}ms"
            )

            for t in temps:
                # Materialize faster-whisper's lazy segment generator INSIDE the worker thread so
                # CTranslate2 inference and DTW word timestamps NEVER block uvicorn's event loop.
                def _transcribe_sync(temp_val: float = t) -> Tuple[List[Dict[str, Any]], Any]:
                    segments_gen, info_obj = model.transcribe(
                        audio_array,
                        language=normalized_language,
                        task=task,
                        initial_prompt=prompt,
                        temperature=temp_val,
                        beam_size=BEAM_SIZE,
                        best_of=BEST_OF,
                        compression_ratio_threshold=COMPRESSION_RATIO_THRESHOLD,
                        log_prob_threshold=LOG_PROB_THRESHOLD,
                        no_speech_threshold=NO_SPEECH_THRESHOLD,
                        condition_on_previous_text=CONDITION_ON_PREVIOUS_TEXT,
                        prompt_reset_on_temperature=PROMPT_RESET_ON_TEMPERATURE,
                        repetition_penalty=REPETITION_PENALTY,
                        no_repeat_ngram_size=NO_REPEAT_NGRAM_SIZE,
                        vad_filter=VAD_FILTER,
                        vad_parameters={
                            "threshold": VAD_FILTER_THRESHOLD,
                            "min_silence_duration_ms": req_min_silence,
                            "max_speech_duration_s": req_max_speech,
                        },
                        word_timestamps=want_word_timestamps,
                    )
                    materialized: List[Dict[str, Any]] = []
                    for idx, segment in enumerate(segments_gen):
                        seg_dict: Dict[str, Any] = {
                            "id": idx,
                            "seek": 0,
                            "start": segment.start,
                            "end": segment.end,
                            "text": segment.text,
                            "tokens": [],
                            "temperature": temp_val,
                            "avg_logprob": segment.avg_logprob,
                            "compression_ratio": segment.compression_ratio,
                            "no_speech_prob": segment.no_speech_prob,
                            "audio_start": segment.start,
                            "audio_end": segment.end,
                        }
                        if want_word_timestamps and hasattr(segment, 'words') and segment.words:
                            seg_dict["words"] = [
                                {"word": w.word, "start": w.start, "end": w.end, "probability": w.probability}
                                for w in segment.words
                            ]
                        materialized.append(seg_dict)
                    return materialized, info_obj

                try:
                    segments, info = await loop.run_in_executor(transcription_executor, _transcribe_sync)
                except ValueError as ve:
                    raise HTTPException(status_code=400, detail=str(ve))

                if first_info is None:
                    first_info = info
                    first_segments = segments

                if _looks_like_silence(segments):
                    best = ("", _info_language(info, normalized_language), getattr(info, 'language_probability', 0.0), 0.0, [])
                    logger.info(f"Worker {WORKER_ID} detected silence (temp={t})")
                    return

                is_hallucination = _looks_like_hallucination(segments)

                if not is_hallucination:
                    full_text = " ".join([s["text"].strip() for s in segments]).strip()
                    duration = segments[-1]["end"] if segments else 0.0
                    best = (full_text, _info_language(info, normalized_language), getattr(info, 'language_probability', 0.0), duration, segments)
                    logger.info(f"Worker {WORKER_ID} accepted transcription (temp={t})")
                    return
                else:
                    logger.info(f"Worker {WORKER_ID} rejected transcription as hallucination/low-confidence (temp={t})")

        try:
            await asyncio.wait_for(_decode_and_transcribe(), timeout=TRANSCRIPTION_TIMEOUT_S)
        except asyncio.TimeoutError:
            logger.error(
                f"Worker {WORKER_ID} transcription exceeded TRANSCRIPTION_TIMEOUT_S="
                f"{TRANSCRIPTION_TIMEOUT_S}s for the whole request (temps={temps}) - "
                "aborting so the slot is freed"
            )
            raise HTTPException(status_code=504, detail="Transcription timed out")

        if empty_audio:
            return {
                "text": "",
                "language": normalized_language or "unknown",
                "language_probability": 0.0,
                "duration": 0.0,
                "segments": [],
            }

        if best is None:
            # Fall back to the lowest-temperature attempt (not temp=1.0) when every attempt failed heuristics.
            info = first_info
            segments = first_segments
            full_text = " ".join([s["text"].strip() for s in segments]).strip()
            duration = segments[-1]["end"] if segments else 0.0
            lang_prob = getattr(info, 'language_probability', 0.0) if info else 0.0
            best = (full_text, _info_language(info, normalized_language), lang_prob, duration, segments)

        full_text, detected_language, detected_language_probability, duration, segments = best
        logger.info(f"Worker {WORKER_ID} transcription completed - language: {detected_language}, language_probability: {detected_language_probability}")

        processing_time = time.time() - start_time
        logger.info(
            f"Worker {WORKER_ID} completed in {processing_time:.2f}s - "
            f"Duration: {duration:.2f}s, Segments: {len(segments)}, Language: {detected_language}"
        )

        # Return format expected by TINA RemoteTranscriber
        response = {
            "text": full_text,
            "language": detected_language,
            "language_probability": detected_language_probability,
            "duration": duration,
            "segments": segments,
        }

        # CTranslate2 handles memory management automatically

        return response

    except HTTPException:
        # Re-raise HTTP exceptions (400, 413, 429, 503, 504, etc.)
        raise
    except Exception as e:
        logger.error(f"Worker {WORKER_ID} transcription failed: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        # Keep counters and semaphore balanced even on early failures.
        if active_counted or tier_admitted:
            async with active_requests_lock:
                if active_counted:
                    if transcription_tier == "deferred":
                        active_deferred_requests = max(0, active_deferred_requests - 1)
                    else:
                        active_realtime_requests = max(0, active_realtime_requests - 1)
                    active_counted = False
                if tier_admitted:
                    if transcription_tier == "deferred":
                        admitted_deferred_requests = max(0, admitted_deferred_requests - 1)
                    else:
                        admitted_realtime_requests = max(0, admitted_realtime_requests - 1)
                    tier_admitted = False

        if waiting_counted:
            async with waiting_requests_lock:
                waiting_requests = max(0, waiting_requests - 1)
            waiting_counted = False

        if semaphore_acquired:
            transcription_semaphore.release()


@app.get("/")
async def root():
    """Root endpoint with service info"""
    return {
        "service": "TINA Transcription Service",
        "worker_id": WORKER_ID,
        "model": MODEL_SIZE,
        "device": DEVICE,
        "status": "ready" if model is not None else "initializing",
        "endpoints": {
            "transcribe": "/v1/audio/transcriptions",
            "health": "/health"
        }
    }


if __name__ == "__main__":
    uvicorn.run(
        "transcription.main:app",
        host="0.0.0.0",
        port=8000,
        log_level="info"
    )
