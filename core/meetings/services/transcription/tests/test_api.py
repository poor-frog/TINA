"""OpenAI-compatible transcription endpoint — auth + request-validation contract.

The happy path (real model inference) is a GPU/integration concern, exercised by the deploy
unit's smoke, not the unit gate. Here we pin the seam the bot's whisper client relies on:
token auth and multipart validation, both reachable without loading a model.
"""
from __future__ import annotations


def test_transcribe_requires_token_when_configured(client, monkeypatch):
    import transcription.main as svc

    monkeypatch.setattr(svc, "API_TOKEN", "secret-token")
    # No X-API-Key / Bearer → rejected before any model work.
    r = client.post(
        "/v1/audio/transcriptions",
        files={"file": ("a.wav", b"RIFF....", "audio/wav")},
        data={"model": "large-v3-turbo"},
    )
    assert r.status_code == 401


def test_transcribe_rejects_missing_file(client, monkeypatch):
    import transcription.main as svc

    # No token configured → auth open; FastAPI multipart validation rejects the missing file.
    monkeypatch.setattr(svc, "API_TOKEN", "")
    r = client.post("/v1/audio/transcriptions", data={"model": "large-v3-turbo"})
    assert r.status_code == 422


def _wav_bytes(samples, sample_rate: int = 16000) -> bytes:
    import io
    import soundfile as sf

    buf = io.BytesIO()
    sf.write(buf, samples, sample_rate, format="WAV")
    return buf.getvalue()


class _RecordingModel:
    def __init__(self, *, fail_value_error: bool = False, hallucinate_all: bool = False):
        self.calls: list[dict] = []
        self.fail_value_error = fail_value_error
        self.hallucinate_all = hallucinate_all

    def transcribe(self, audio, **kwargs):
        self.calls.append({"audio": audio, **kwargs})
        if self.fail_value_error:
            raise ValueError(f"Unsupported language: {kwargs.get('language')}")
        temp = kwargs.get("temperature", 0.0)
        seg = type(
            "Seg",
            (),
            {
                "start": 0.0,
                "end": 0.5,
                "text": f"t={temp}",
                "avg_logprob": -5.0 if self.hallucinate_all else -0.1,
                "compression_ratio": 3.0 if self.hallucinate_all else 1.1,
                "no_speech_prob": 0.1,
                "words": None,
            },
        )()
        info = type("Info", (), {"language": kwargs.get("language") or "vi", "language_probability": 0.99})()
        return iter([seg]), info


def test_upload_exceeding_max_bytes_returns_413_before_semaphore(client, monkeypatch):
    import transcription.main as svc

    monkeypatch.setattr(svc, "API_TOKEN", "")
    monkeypatch.setattr(svc, "model", _RecordingModel())
    monkeypatch.setattr(svc, "MAX_UPLOAD_BYTES", 128)
    r = client.post(
        "/v1/audio/transcriptions",
        files={"file": ("big.wav", b"x" * 256, "audio/wav")},
        data={"model": "large-v3-turbo"},
    )
    assert r.status_code == 413
    assert svc.transcription_semaphore._value == svc.MAX_CONCURRENT_TRANSCRIPTIONS


def test_soundfile_resamples_48khz_stereo_to_16khz_mono(client, monkeypatch):
    import numpy as np
    import transcription.main as svc

    monkeypatch.setattr(svc, "API_TOKEN", "")
    rec = _RecordingModel()
    monkeypatch.setattr(svc, "model", rec)
    stereo_48k = np.zeros((4800, 2), dtype=np.float32)  # 0.1s stereo at 48 kHz
    r = client.post(
        "/v1/audio/transcriptions",
        files={"file": ("stereo48k.wav", _wav_bytes(stereo_48k, 48000), "audio/wav")},
        data={"model": "large-v3-turbo"},
    )
    assert r.status_code == 200
    assert len(rec.calls) == 1
    assert rec.calls[0]["audio"].ndim == 1
    assert rec.calls[0]["audio"].shape[0] == 1600  # 0.1s at 16 kHz


def test_language_normalization_and_value_error_returns_400(client, monkeypatch):
    import numpy as np
    import transcription.main as svc

    monkeypatch.setattr(svc, "API_TOKEN", "")
    rec = _RecordingModel()
    monkeypatch.setattr(svc, "model", rec)
    wav = _wav_bytes(np.zeros(1600, dtype=np.float32), 16000)

    for raw_lang, expected in [("auto", None), ("", None), ("vi-VN", "vi"), ("en_US", "en")]:
        r = client.post(
            "/v1/audio/transcriptions",
            files={"file": ("a.wav", wav, "audio/wav")},
            data={"model": "large-v3-turbo", "language": raw_lang},
        )
        assert r.status_code == 200
        assert rec.calls[-1]["language"] == expected

    # Model ValueError (e.g. unsupported ISO code) maps to 400, not 500.
    monkeypatch.setattr(svc, "model", _RecordingModel(fail_value_error=True))
    r_bad = client.post(
        "/v1/audio/transcriptions",
        files={"file": ("a.wav", wav, "audio/wav")},
        data={"model": "large-v3-turbo", "language": "zz"},
    )
    assert r_bad.status_code == 400


def test_invalid_numeric_form_params_return_400(client, monkeypatch):
    import numpy as np
    import transcription.main as svc

    monkeypatch.setattr(svc, "API_TOKEN", "")
    monkeypatch.setattr(svc, "model", _RecordingModel())
    wav = _wav_bytes(np.zeros(1600, dtype=np.float32), 16000)

    r_temp = client.post(
        "/v1/audio/transcriptions",
        files={"file": ("a.wav", wav, "audio/wav")},
        data={"model": "large-v3-turbo", "temperature": "not-a-float"},
    )
    assert r_temp.status_code == 400

    r_sil = client.post(
        "/v1/audio/transcriptions",
        files={"file": ("a.wav", wav, "audio/wav")},
        data={"model": "large-v3-turbo", "min_silence_duration_ms": "-10"},
    )
    assert r_sil.status_code == 400


def test_production_fails_closed_when_api_token_empty(client, monkeypatch):
    import numpy as np
    import transcription.main as svc

    monkeypatch.setattr(svc, "API_TOKEN", "")
    monkeypatch.setattr(svc, "_TINA_ENV", "production")
    monkeypatch.setattr(svc, "model", _RecordingModel())
    wav = _wav_bytes(np.zeros(1600, dtype=np.float32), 16000)
    r = client.post(
        "/v1/audio/transcriptions",
        files={"file": ("a.wav", wav, "audio/wav")},
        data={"model": "large-v3-turbo"},
    )
    assert r.status_code == 503


def test_temperature_fallback_uses_lowest_temp_not_1_0(client, monkeypatch):
    import numpy as np
    import transcription.main as svc

    monkeypatch.setattr(svc, "API_TOKEN", "")
    monkeypatch.setattr(svc, "USE_TEMPERATURE_FALLBACK", True)
    monkeypatch.setattr(svc, "model", _RecordingModel(hallucinate_all=True))
    wav = _wav_bytes(np.zeros(1600, dtype=np.float32), 16000)
    r = client.post(
        "/v1/audio/transcriptions",
        files={"file": ("a.wav", wav, "audio/wav")},
        data={"model": "large-v3-turbo"},
    )
    assert r.status_code == 200
    assert r.json()["text"] == "t=0.0"


def test_ffmpeg_fallback_cleans_up_temp_files_on_failure(client, monkeypatch, tmp_path):
    import subprocess
    import tempfile
    import transcription.main as svc

    monkeypatch.setattr(svc, "API_TOKEN", "")
    monkeypatch.setattr(svc, "model", _RecordingModel())
    created_paths: list[str] = []
    real_ntf = tempfile.NamedTemporaryFile

    def _tracking_ntf(*args, **kwargs):
        kwargs["dir"] = str(tmp_path)
        f = real_ntf(*args, **kwargs)
        created_paths.append(f.name)
        return f

    def _fail_ffmpeg(*_args, **_kwargs):
        return subprocess.CompletedProcess(["ffmpeg"], 1, b"", b"corrupt stream")

    monkeypatch.setattr(svc.tempfile, "NamedTemporaryFile", _tracking_ntf)
    monkeypatch.setattr(svc.subprocess, "run", _fail_ffmpeg)
    r = client.post(
        "/v1/audio/transcriptions",
        files={"file": ("corrupt.webm", b"not-valid-audio-bytes", "audio/webm")},
        data={"model": "large-v3-turbo"},
    )
    assert r.status_code == 400
    assert created_paths, "expected ffmpeg fallback temp file to be created"
    assert list(tmp_path.iterdir()) == [], "temp files leaked after ffmpeg failure"


def test_decoded_duration_cap_and_non_finite_sanitization(client, monkeypatch):
    import numpy as np
    import transcription.main as svc

    monkeypatch.setattr(svc, "API_TOKEN", "")
    rec = _RecordingModel()
    monkeypatch.setattr(svc, "model", rec)

    # P1-2: decoded audio exceeding MAX_AUDIO_DURATION_S returns 413.
    monkeypatch.setattr(svc, "MAX_AUDIO_DURATION_S", 0.05)
    wav_long = _wav_bytes(np.zeros(1600, dtype=np.float32), 16000)  # 0.1s > 0.05s
    r_long = client.post(
        "/v1/audio/transcriptions",
        files={"file": ("long.wav", wav_long, "audio/wav")},
        data={"model": "large-v3-turbo"},
    )
    assert r_long.status_code == 413

    # P1-2: NaN/Inf samples in float32 WAV are sanitized to finite before model.transcribe.
    monkeypatch.setattr(svc, "MAX_AUDIO_DURATION_S", 60.0)
    bad_samples = np.array([0.0, float("nan"), float("inf"), float("-inf")] * 400, dtype=np.float32)
    import io
    import soundfile as sf
    buf = io.BytesIO()
    sf.write(buf, bad_samples, 16000, format="WAV", subtype="FLOAT")
    r_san = client.post(
        "/v1/audio/transcriptions",
        files={"file": ("nan.wav", buf.getvalue(), "audio/wav")},
        data={"model": "large-v3-turbo"},
    )
    assert r_san.status_code == 200
    assert np.all(np.isfinite(rec.calls[-1]["audio"]))


def test_resample_to_16k_attenuates_above_nyquist_aliasing():
    import numpy as np
    import transcription.main as svc

    # 20 kHz sine sampled at 48 kHz is well above 16 kHz Nyquist (8 kHz) — anti-aliasing FIR must suppress it.
    t = np.arange(4800, dtype=np.float64) / 48000.0
    tone_20khz = np.sin(2.0 * np.pi * 20000.0 * t).astype(np.float32)
    out = svc._resample_to_16k(tone_20khz, 48000, 16000)
    assert out.shape == (1600,)
    rms = float(np.sqrt(np.mean(out[100:-100] ** 2)))
    assert rms < 0.05, f"expected strong attenuation of 20kHz aliasing tone, got rms={rms:.4f}"


def test_none_info_language_falls_back_to_unknown_string(client, monkeypatch):
    import numpy as np
    import transcription.main as svc

    class _SilentNoneLangModel:
        def transcribe(self, *_args, **_kwargs):
            return iter([]), type("Info", (), {"language": None, "language_probability": 0.0})()

    monkeypatch.setattr(svc, "API_TOKEN", "")
    monkeypatch.setattr(svc, "model", _SilentNoneLangModel())
    wav = _wav_bytes(np.zeros(1600, dtype=np.float32), 16000)
    r = client.post(
        "/v1/audio/transcriptions",
        files={"file": ("silent.wav", wav, "audio/wav")},
        data={"model": "large-v3-turbo"},
    )
    assert r.status_code == 200
    assert r.json()["language"] == "unknown"
