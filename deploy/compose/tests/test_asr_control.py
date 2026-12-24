"""Per-account resource arbitration; no real model, Docker or LaunchAgent is changed."""
import copy
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import json
import importlib.util
import os
import subprocess
import threading
from types import SimpleNamespace
import urllib.request
import urllib.error
from http.server import ThreadingHTTPServer

BIN = Path(__file__).resolve().parent.parent / "bin"
spec = importlib.util.spec_from_file_location("asr_control", BIN / "asr_control.py")
control = importlib.util.module_from_spec(spec); spec.loader.exec_module(control)


class Identity:
    def __init__(self):
        self.users = {"1": {"backend": "viegem", "enabled": True, "revision": 0},
                      "2": {"backend": "viegem", "enabled": True, "revision": 0}}
    def read(self, user_id=None):
        return {"account": copy.deepcopy(self.users.get(user_id)),
                "counts": {name: sum(u["enabled"] and u["backend"] == name for u in self.users.values()) for name in control.BACKENDS}}
    def update(self, uid, backend, enabled, revision):
        if self.users[uid]["revision"] != revision: raise control.ControlError(409, "Stale")
        self.users[uid] = {"backend": backend, "enabled": enabled, "revision": revision + 1}


class Workers:
    def __init__(self): self.running = {name: True for name in control.BACKENDS}; self.calls = []; self.busy_now = False; self.fail_start = False; self.can_drain = True
    def status(self, name): return {"running": self.running[name], "ready": self.running[name]}
    def start(self, name):
        if self.fail_start: raise control.ControlError(503, "Startup failed")
        self.calls.append(("start", name)); self.running[name] = True
    def stop(self, name): self.calls.append(("stop", name)); self.running[name] = False
    def busy(self): return self.busy_now
    def drain(self, name, enabled): self.calls.append(("drain", name, enabled)); return self.can_drain


class ControlTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(); self.addCleanup(directory.cleanup)
        self.identity, self.workers = Identity(), Workers()
        self.controller = control.Controller(self.identity, self.workers, Path(directory.name) / "state.json", "fixture", grace=0)

    def test_launchagent_bootstrap_retries_transient_unloading_status(self):
        calls = []
        def run(args, **kwargs):
            calls.append(args)
            return subprocess.CompletedProcess(args, 5 if len(calls) == 1 else 0)
        with patch.dict("sys.modules", {"stack": SimpleNamespace(run=run)}), \
             patch.object(control.time, "sleep") as sleep:
            control.bootstrap_launchagent(Path("/fixture/asr-control.plist"))
        self.assertEqual(len(calls), 2)
        sleep.assert_called_once_with(1)

    def test_install_persists_enabled_profiles_without_persisting_tts_token(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            selected = SimpleNamespace(env={'COMPOSE_PROFILES': 'asr,speech', 'TTS_API_TOKEN': 'must-not-persist'},
                env_file=root / 'main.env', project='fixture', files=[str(root / 'compose.yml')], control_port=18987,
                services={'admin-api': {'environment': {'INTERNAL_API_SECRET': 'fixture-control-secret'}}})
            identity = control.instance_of(selected)
            fake_stack = SimpleNamespace(ROOT=root, HERE=BIN.parent, CUDA_OVERLAY='unused-overlay')
            responses = [control.ControlError(503, 'not running'), {'instance': identity}]
            with patch.dict('sys.modules', {'stack': fake_stack}), patch.object(control.Path, 'home', return_value=root), \
                 patch.object(control.platform, 'system', return_value='Linux'), \
                 patch.object(control, 'request_json', side_effect=responses), \
                 patch.object(control.socket, 'socket') as sock, patch.object(control.subprocess, 'Popen'):
                sock.return_value.__enter__.return_value.connect_ex.return_value = 1
                control.install(selected)
            saved = json.loads((root / '.config/tina/asr-control' / identity / 'config.json').read_text())
            self.assertEqual(saved['env']['COMPOSE_PROFILES'], 'asr,speech')
            self.assertNotIn('TTS_API_TOKEN', saved['env'])

    def test_missing_optional_viegem_profile_keeps_runtime_status_available(self):
        selected = SimpleNamespace(services={"admin-api": {"environment": {}}}, viegem_device="disabled")
        self.controller.workers = control.Workers(selected)
        with patch.object(control, "request_json") as probe:
            result = self.controller.status("1")
        self.assertFalse(result["workers"]["viegem"]["running"])
        self.assertFalse(result["workers"]["viegem"]["ready"])
        self.assertEqual(set(result["workers"]), {"viegem"})
        probe.assert_not_called()

    def test_native_mps_status_does_not_require_a_compose_viegem_service(self):
        selected = SimpleNamespace(services={"admin-api": {"environment": {}}}, context="orbstack", viegem_device="mps",
                                   native_viegem_access=lambda: ("192.168.139.3", "http://192.168.139.3:18005"))
        with tempfile.TemporaryDirectory() as directory, patch.object(control.Path, "home", return_value=Path(directory)), \
             patch.dict("sys.modules", {"native_viegem": SimpleNamespace(LABEL="local.tina.viegem", ROOT=BIN.parents[2])}), \
             patch.object(control, "request_json", return_value={
                "model": {"asr_model": "5CD-AI/VieGem-ASR", "device": "mps"}}) as probe:
            workers = control.Workers(selected)
            result = workers.status("apple")
            cpu_result = workers.status("viegem")
        self.assertTrue(result["ready"])
        self.assertEqual(result["device"], "mps")
        self.assertFalse(cpu_result["running"])
        self.assertEqual(cpu_result["device"], "cpu")
        probe.assert_called_once_with("http://192.168.139.3:18005/status", timeout=1)

    def test_orbstack_preserves_owned_loopback_worker_after_context_switch(self):
        root = BIN.parents[2]
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            selected = SimpleNamespace(services={"admin-api": {"environment": {}}},
                context="orbstack", viegem_device="mps", env_file=home / "main.env",
                native_viegem_access=lambda: ("192.168.139.3", "http://192.168.139.3:18005"))
            agent = home / "Library/LaunchAgents/local.tina.viegem.plist"
            agent.parent.mkdir(parents=True)
            with patch.object(control.Path, "home", return_value=home), \
                 patch.dict("sys.modules", {"native_viegem": SimpleNamespace(LABEL="local.tina.viegem", ROOT=root)}):
                for env_file, expected_host in [(selected.env_file, "127.0.0.1"),
                                                (home / "other.env", "192.168.139.3")]:
                    agent.write_bytes(control.plistlib.dumps({"WorkingDirectory": str(root), "EnvironmentVariables": {
                        "TINA_VIEGEM_HOST": "127.0.0.1", "TINA_VIEGEM_ENV_FILE": str(env_file.resolve())}}))
                    self.assertEqual(control.Workers(selected).endpoint("apple"), f"http://{expected_host}:18005")

    def test_kiri_native_mps_controller_probes_loopback(self):
        selected = SimpleNamespace(services={"admin-api": {"environment": {}}},
            context="kiri", viegem_device="mps",
            native_viegem_access=lambda: ("127.0.0.1", "http://host.docker.internal:18005"))
        with patch.object(control, "request_json", return_value={
                "model": {"asr_model": "5CD-AI/VieGem-ASR", "device": "mps"}}) as probe:
            result = control.Workers(selected).status("apple")
        self.assertTrue(result["ready"])
        probe.assert_called_once_with("http://127.0.0.1:18005/status", timeout=1)

    def test_native_mps_apple_drain_uses_viegem_hmac_scope_and_token_fallback(self):
        import hmac
        selected = SimpleNamespace(
            services={"admin-api": {"environment": {"INTERNAL_API_SECRET": "internal", "TINA_VIEGEM_TOKEN": "mps-token"}}},
            context="kiri",
            viegem_device="mps",
            native_viegem_access=lambda: ("127.0.0.1", "http://host.docker.internal:18005"),
        )
        workers = control.Workers(selected)
        self.assertEqual(workers.credential("apple"), "mps-token")
        expected_key = hmac.new(b"internal", b"tina-asr-drain:v1:viegem", "sha256").hexdigest()
        with patch.object(control, "request_json", return_value={"ok": True}) as post:
            self.assertTrue(workers.drain("apple", True))
        post.assert_called_once_with(
            "http://127.0.0.1:18005/internal/drain",
            {"X-ASR-Control-Key": expected_key},
            {"draining": True},
        )

    def test_pause_keeps_worker_required_by_another_account(self):
        self.controller.select("1", "viegem", False, 0)
        self.assertTrue(self.workers.running["viegem"])
        self.assertEqual(self.identity.users["2"]["backend"], "viegem")
        self.controller.select("2", "viegem", False, 0)
        self.assertFalse(self.workers.running["viegem"])
    def test_busy_sessions_and_inflight_audio_prevent_stop(self):
        self.workers.busy_now = True
        self.controller.select("1", "viegem", False, 0); self.controller.select("2", "viegem", False, 0)
        self.assertTrue(self.workers.running["viegem"])
        self.workers.busy_now = False; self.workers.can_drain = False; self.controller.reconcile()
        self.assertTrue(self.workers.running["viegem"])
        self.workers.can_drain = True; self.controller.reconcile(); self.assertFalse(self.workers.running["viegem"])
    def test_failed_identity_recheck_reopens_drained_worker(self):
        original = self.identity.read
        def fail(_=None): raise control.ControlError(503, "Identity unavailable")
        self.identity.read = fail
        with self.assertRaises(control.ControlError): self.controller._retire({"viegem": 0})
        self.assertIn(("drain", "viegem", False), self.workers.calls)
        self.assertTrue(self.workers.running["viegem"])
        self.identity.read = original
    def test_recent_completed_audio_defers_retirement(self):
        self.controller.grace = 10
        self.controller.unneeded_since["viegem"] = -1000
        original = self.workers.status
        self.workers.status = lambda name: {**original(name), "idle_seconds": 2}
        self.controller._retire({"viegem": 0})
        self.assertTrue(self.workers.running["viegem"])
        self.assertFalse(any(call[0] == "drain" for call in self.workers.calls))
    def test_failed_start_and_stale_selection_never_overwrite_preferences(self):
        before = copy.deepcopy(self.identity.users); self.workers.fail_start = True
        with self.assertRaises(control.ControlError): self.controller.select("1", "viegem", True, 0)
        self.assertEqual(self.identity.users, before)
        self.workers.fail_start = False
        with self.assertRaises(control.ControlError): self.controller.select("1", "viegem", True, 99)
        self.assertEqual(self.identity.users, before)

    def test_http_requires_derived_key_and_rejects_extra_fields(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), control.handler(self.controller, "control-private"))
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        self.addCleanup(server.server_close); self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_port}/runtime"
        def call(payload, key):
            req = urllib.request.Request(url, data=json.dumps(payload).encode(), headers={"X-ASR-Control-Key": key})
            try:
                with urllib.request.urlopen(req) as response: return response.status, json.load(response)
            except urllib.error.HTTPError as error: return error.code, json.load(error)
        payload = {"user_id": "1", "backend": "viegem", "enabled": True, "revision": 0}
        self.assertEqual(call(payload, "wrong")[0], 401)
        self.assertEqual(call({**payload, "command": "stop everything"}, "control-private")[0], 422)
        self.assertEqual(call({**payload, "backend": "gipformer"}, "control-private")[0], 422)
        code, body = call(payload, "control-private")
        self.assertEqual(code, 200)
        self.assertEqual(body["account"]["backend"], "viegem")
        self.assertNotIn("control-private", str(body))

    def test_discord_sessions_hold_workers_and_unavailable_connector_fails_safe(self):
        root = Path(__file__).resolve().parents[3]
        spec = importlib.util.spec_from_file_location("deployment_stack", root / "deploy/compose/bin/stack.py")
        stack = importlib.util.module_from_spec(spec); spec.loader.exec_module(stack)
        selected = SimpleNamespace(config={"networks": {"tina": {"name": "test-net"}}}, env={},
            services={"discord-connector": {}, "admin-api": {"environment": {}}}, endpoint=lambda *_: "http://127.0.0.1:18101")
        workers = control.Workers(selected)
        with patch.dict("sys.modules", {"stack": stack}), patch.object(stack, "run", return_value=SimpleNamespace(returncode=0, stdout="")), \
             patch.object(control, "request_json", return_value={"sessions": 1}):
            self.assertTrue(workers.busy())
        with patch.dict("sys.modules", {"stack": stack}), patch.object(stack, "run", return_value=SimpleNamespace(returncode=0, stdout="")), \
             patch.object(control, "request_json", side_effect=control.ControlError(503, "unavailable")):
            self.assertTrue(workers.busy())

    def test_one_click_switch_starts_cuda_and_retires_unused_cpu_worker(self):
        class MultiIdentity:
            def __init__(self):
                self.users = {"1": {"backend": "viegem", "enabled": True, "revision": 0}}
            def read(self, user_id=None):
                return {
                    "account": copy.deepcopy(self.users.get(user_id)),
                    "counts": {
                        name: sum(u["enabled"] and u["backend"] == name for u in self.users.values())
                        for name in ("viegem", "nvidia")
                    },
                }
            def update(self, uid, backend, enabled, revision):
                self.users[uid] = {"backend": backend, "enabled": enabled, "revision": revision + 1}

        class MultiWorkers(Workers):
            def __init__(self):
                self.running = {"viegem": True, "nvidia": False}
                self.calls = []; self.busy_now = False; self.fail_start = False; self.can_drain = True

        with tempfile.TemporaryDirectory() as directory:
            ident, workers = MultiIdentity(), MultiWorkers()
            ctrl = control.Controller(ident, workers, Path(directory) / "state.json", "fixture", grace=0)
            after = ctrl.select("1", "nvidia", True, 0)
            self.assertEqual(after["account"]["backend"], "nvidia")
            self.assertTrue(workers.running["nvidia"])
            self.assertFalse(workers.running["viegem"])
            self.assertIn(("start", "nvidia"), workers.calls)
            self.assertIn(("stop", "viegem"), workers.calls)

    def test_remote_nvidia_credential_never_falls_back_to_viegem_token_and_uses_db_settings(self):
        selected = SimpleNamespace(
            services={"admin-api": {"environment": {"TINA_VIEGEM_TOKEN": "cpu-secret", "INTERNAL_API_SECRET": "internal"}}},
            viegem_device="disabled",
            endpoint=lambda name, port: "http://admin-api:8001" if name == "admin-api" else "",
        )
        workers = control.Workers(selected)
        db_reply = {"value": {"nvidia_url": "https://gpu.example.test:8083", "nvidia_token": "gpu-db-secret"}}
        with patch.object(control, "request_json", return_value=db_reply):
            self.assertEqual(workers.endpoint("nvidia"), "https://gpu.example.test:8083")
            self.assertEqual(workers.credential("nvidia"), "gpu-db-secret")
        with patch.object(control, "request_json", return_value={"value": {}}):
            self.assertEqual(workers.credential("nvidia"), "")
        self.assertEqual(control._host_url("http://host.docker.internal:8083/v1"), "http://127.0.0.1:8083/v1")
        self.assertEqual(control._host_url("http://host.docker.internal.evil.test:8083"), "http://host.docker.internal.evil.test:8083")

    def test_unexpected_local_worker_raises_and_remote_health_requires_ok_status(self):
        selected_local = SimpleNamespace(
            services={"viegem": {}, "admin-api": {"environment": {}}},
            viegem_device="cpu",
            endpoint=lambda name, port: "http://127.0.0.1:18005",
        )
        with patch.object(control, "request_json", return_value={"model": {"asr_model": "other-model"}}):
            with self.assertRaises(control.ControlError):
                control.Workers(selected_local).status("viegem")

        selected_remote = SimpleNamespace(
            services={"admin-api": {"environment": {"TINA_NVIDIA_URL": "https://gpu.example.test"}}},
            viegem_device="disabled",
            endpoint=lambda name, port: "",
        )
        with patch.object(control, "request_json", side_effect=[control.ControlError(503, "no status"), {"status": "loading"}]):
            loading = control.Workers(selected_remote).status("nvidia")
            self.assertFalse(loading["running"])
            self.assertFalse(loading["ready"])
        with patch.object(control, "request_json", side_effect=[control.ControlError(503, "no status"), {"status": "ok"}]):
            ready = control.Workers(selected_remote).status("nvidia")
            self.assertTrue(ready["running"])
            self.assertTrue(ready["ready"])

    def test_ssrf_url_validation_pinned_dns_and_redirect_blocking(self):
        for bad in (
            "http://169.254.169.254/latest/meta-data",
            "http://169.254.170.2/v2/credentials",
            "http://[fd00:ec2::254]/latest/meta-data",
            "http://[::ffff:169.254.169.254]/latest",
            "http://metadata.google.internal./computeMetadata/v1",
            "http://2852039166/",
            "http://0xa9fea9fe/",
            "http://169.254.43518/",
            "http://0251.0376.0251.0376/",
            "file:///etc/passwd",
            "http://user:pass@gpu.example.test:8083",
            "http://gpu.example.test:notaport",
        ):
            with self.assertRaises(control.ControlError, msg=bad):
                control.validate_asr_url(bad, allow_loopback=True)

        for loopback_bad in ("http://127.0.0.1:8001", "http://[::1]:8001", "http://localhost:8001", "http://admin-api:8001"):
            with self.assertRaises(control.ControlError, msg=loopback_bad):
                control.validate_asr_url(loopback_bad, allow_loopback=False, blocked_hosts={"admin-api"})

        # DNS resolving to IMDS IPv4 or IPv6 must fail closed inside _resolve_pinned.
        for bad_ip in ("169.254.169.254", "fd00:ec2::254"):
            with patch.object(control.socket, "getaddrinfo", return_value=[(2, 1, 6, "", (bad_ip, 80))]):
                with self.assertRaises(control.ControlError, msg=bad_ip):
                    control._resolve_pinned("rebind.example.test", 80, allow_loopback=True)

        # Redirect responses must be rejected by request_json() (not followed).
        from http.server import BaseHTTPRequestHandler
        class _RedirectHandler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(302)
                self.send_header("Location", "http://169.254.169.254/latest/meta-data")
                self.end_headers()
            def log_message(self, *args):
                pass
        srv = ThreadingHTTPServer(("127.0.0.1", 0), _RedirectHandler)
        th = threading.Thread(target=srv.serve_forever, daemon=True); th.start()
        self.addCleanup(srv.server_close); self.addCleanup(srv.shutdown)
        with self.assertRaises(control.ControlError) as ctx:
            control.request_json(f"http://127.0.0.1:{srv.server_port}/status", timeout=3)
        self.assertEqual(ctx.exception.status, 503)

    def test_controller_isolates_single_backend_status_control_error(self):
        class _TwoBackendIdentity:
            def __init__(self):
                self.users = {"1": {"backend": "viegem", "enabled": True, "revision": 0}}
            def read(self, user_id=None):
                return {
                    "account": copy.deepcopy(self.users.get(user_id)),
                    "counts": {
                        "viegem": sum(u["enabled"] and u["backend"] == "viegem" for u in self.users.values()),
                        "nvidia": sum(u["enabled"] and u["backend"] == "nvidia" for u in self.users.values()),
                    },
                }
            def update(self, uid, backend, enabled, revision):
                self.users[uid] = {"backend": backend, "enabled": enabled, "revision": revision + 1}

        class _FlakyPortWorkers(Workers):
            def __init__(self):
                super().__init__()
                self.running = {"viegem": False, "nvidia": True}
            def status(self, name):
                if name == "viegem":
                    raise control.ControlError(503, "Unexpected worker on ASR port")
                return {"running": self.running[name], "ready": self.running[name]}

        with tempfile.TemporaryDirectory() as d:
            ident = _TwoBackendIdentity()
            workers = _FlakyPortWorkers()
            ctrl = control.Controller(ident, workers, Path(d) / "state.json", "fixture", grace=0)
            st = ctrl.status("1")
            self.assertFalse(st["workers"]["viegem"]["running"])
            self.assertTrue(st["workers"]["nvidia"]["ready"])
            # Switching to healthy nvidia must succeed even though viegem's port throws in _retire() / status().
            switched = ctrl.select("1", "nvidia", True, 0)
            self.assertEqual(switched["account"]["backend"], "nvidia")
            self.assertEqual(switched["account"]["revision"], 1)
            # Reconcile must continue past broken viegem and start/reconcile healthy nvidia.
            workers.running["nvidia"] = False
            ctrl.reconcile()
            self.assertIn(("start", "nvidia"), workers.calls)
