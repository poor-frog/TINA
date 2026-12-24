"""Account-scoped control for the ASR workers on the separate Speech EC2 instance."""
import hashlib
import hmac
import ipaddress
import json
import os
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from urllib.parse import urlencode, urlsplit

from asr_control import ControlError, ControlServer, Controller, handler, request_json
from preflight import audio_probe_body


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ControlError(503, "ASR endpoint must not redirect")


def _reject_metadata_url(url):
    parsed = urlsplit(url)
    host = (parsed.hostname or "").strip().lower()
    if parsed.scheme not in ("http", "https") or not host:
        raise ControlError(422, "ASR worker URL must use http or https")
    if host in ("metadata.google.internal", "metadata"):
        raise ControlError(422, "ASR worker URL may not target instance metadata")
    try:
        if ipaddress.ip_address(host).is_link_local:
            raise ControlError(422, "ASR worker URL may not target link-local addresses")
    except ValueError:
        pass
    return url.rstrip("/")

SECRET = os.environ["TINA_INTERNAL_API_SECRET"]
ADMIN_URL = os.environ.get("ADMIN_API_URL", "http://admin-api:8001").rstrip("/")
MODELS = {
    "viegem": "5CD-AI/VieGem-ASR",
    "nvidia": "whisper-1",
    "apple": "whisper-1",
}
DEFAULT_DEVICES = {
    "viegem": "cpu",
    "nvidia": "cuda",
    "apple": "mps",
}


class Identity:
    def __init__(self):
        self.headers = {"X-Internal-Secret": SECRET}

    def read(self, user_id=None):
        return request_json(
            ADMIN_URL + "/internal/transcription/runtime?" + urlencode({"user_id": user_id or ""}),
            self.headers, timeout=5,
        )

    def update(self, user_id, backend, enabled, revision):
        return request_json(
            ADMIN_URL + f"/internal/users/{user_id}/transcription-runtime", self.headers,
            {"backend": backend, "enabled": "true" if enabled else "false", "expected_revision": revision},
            method="PUT", timeout=8,
        )


class RemoteWorkers:
    def configuration(self, backend):
        if backend not in MODELS:
            raise ControlError(422, "Unknown ASR backend")
        settings = request_json(
            ADMIN_URL + "/internal/settings/transcription", {"X-Internal-Secret": SECRET}, timeout=5,
        ).get("value", {})
        url, token = settings.get(backend + "_url"), settings.get(backend + "_token")
        if not url or not token:
            raise ControlError(422, "Configure the ASR worker URL and token in Global defaults")
        return _reject_metadata_url(url), token

    def status(self, backend):
        default_device = DEFAULT_DEVICES.get(backend, "cpu")
        try:
            url, _ = self.configuration(backend)
            try:
                data = request_json(url + "/status", timeout=4)
                model = data.get("model") if isinstance(data, dict) else None
                if isinstance(model, dict):
                    if backend == "viegem" and model.get("asr_model") != MODELS[backend]:
                        raise ControlError(503, "Unexpected worker on the ASR endpoint")
                    if model.get("asr_model"):
                        draining = bool(data.get("draining"))
                        return {
                            "running": True, "ready": not draining,
                            "device": model.get("device", default_device), "draining": draining,
                        }
            except ControlError:
                if backend == "viegem":
                    raise
            health = request_json(url + "/health", timeout=4)
            if isinstance(health, dict) and health.get("status") == "ok":
                return {"running": True, "ready": True, "device": default_device, "draining": False}
            return {"running": False, "ready": False, "device": default_device}
        except ControlError:
            return {"running": False, "ready": False, "device": default_device}

    def start(self, backend):
        url, token = self.configuration(backend)
        if not self.status(backend)["ready"]:
            raise ControlError(503, "The selected worker on EC2 Speech is not ready")
        content_type, body = audio_probe_body(MODELS[backend])
        request = urllib.request.Request(
            url + "/v1/audio/transcriptions", data=body,
            headers={"Authorization": "Bearer " + token, "Content-Type": content_type}, method="POST",
        )
        opener = urllib.request.build_opener(_NoRedirect())
        try:
            with opener.open(request, timeout=35) as response:
                reply = json.load(response)
            if not isinstance(reply, dict) or not isinstance(reply.get("text"), str):
                raise ControlError(503, "ASR audio probe returned invalid data")
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, ValueError):
            raise ControlError(503, "ASR authenticated audio probe failed") from None

    def drain(self, backend, enabled):
        # Speech workers have their own deployment lifecycle.
        return False

    def stop(self, backend):
        return None

    def busy(self):
        return True


def main():
    controller = Controller(
        Identity(), RemoteWorkers(), "/state/state.json", "tina-aws-remote-viegem",
        grace=10, revision="aws-v4",
    )
    key = hmac.new(SECRET.encode(), b"tina-asr-control:v1", "sha256").hexdigest()
    base_handler = handler(controller, key)

    class BoundedHandler(base_handler):
        timeout = 10

    server = ControlServer(("0.0.0.0", 18007), BoundedHandler)
    server.daemon_threads = True
    print("ASR bridge running on private Compose network only", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
