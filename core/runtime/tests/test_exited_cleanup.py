"""Tests for exited disposable workload container TTL cleanup and Docker safety guards."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Optional

from runtime_kernel import (
    DockerBackend,
    Enforcer,
    FakeClock,
    Runtime,
    RuntimeState,
    StopReason,
    WorkloadSpec,
)
from runtime_kernel.backend import WorkloadHandle
from runtime_kernel.profiles import Profile, ProfileRegistry, Runnable


class _FakeExitedBackend:
    name = "docker"

    def __init__(self) -> None:
        self.running: dict[str, bool] = {}
        self.exit_codes: dict[str, int] = {}
        self.reclaimed: list[str] = []
        self.force_cleaned: list[str] = []

    def start(self, workload_id: str, runnable, env, resources=None) -> WorkloadHandle:
        self.running[workload_id] = True
        self.exit_codes.pop(workload_id, None)
        return WorkloadHandle(id=workload_id, impl=f"tina-{workload_id}")

    def exit_code(self, h: WorkloadHandle) -> Optional[int]:
        if self.running.get(h.id):
            return None
        return self.exit_codes.get(h.id)

    def terminate(self, h: WorkloadHandle) -> None:
        self.running[h.id] = False
        self.exit_codes.setdefault(h.id, 0)

    def kill(self, h: WorkloadHandle) -> None:
        self.running[h.id] = False
        self.exit_codes.setdefault(h.id, 137)

    def cleanup(self, h: WorkloadHandle) -> None:
        self.force_cleaned.append(h.id)

    def cleanup_exited(self, h: WorkloadHandle) -> bool:
        if self.running.get(h.id):
            return False
        self.reclaimed.append(h.id)
        return True


def _rt(clock: FakeClock, backend: _FakeExitedBackend) -> Runtime:
    reg = ProfileRegistry({
        "meeting-bot": Profile(name="meeting-bot", runnable=Runnable(image="tina/tina-bot:dev"), idle_timeout_sec=0),
        "agent": Profile(name="agent", runnable=Runnable(image="tina/agent:dev"), idle_timeout_sec=60),
    })
    return Runtime(backend=backend, profiles=reg, clock=clock, grace_sec=1.0)


def test_clean_and_failed_stopped_containers_reclaimed_after_their_ttls():
    clock = FakeClock(start=1000.0)
    be = _FakeExitedBackend()
    rt = _rt(clock, be)
    enforcer = Enforcer(rt, clock=clock, stopped_ttl_sec=600.0, failed_ttl_sec=1800.0)
    rt.enforcer = enforcer

    rt.create(WorkloadSpec(workloadId="mtg-1-ok", profile="meeting-bot", env={}))
    rt.create(WorkloadSpec(workloadId="mtg-2-fail", profile="meeting-bot", env={}))

    # Both exit: mtg-1 cleanly (exit 0), mtg-2 with error (exit 1).
    be.running["mtg-1-ok"] = False
    be.exit_codes["mtg-1-ok"] = 0
    be.running["mtg-2-fail"] = False
    be.exit_codes["mtg-2-fail"] = 1

    # First sweep observes both stopped; neither is past its TTL yet.
    assert enforcer.sweep_stopped() == []
    assert rt.get("mtg-1-ok").state is RuntimeState.stopped
    assert rt.get("mtg-2-fail").state is RuntimeState.stopped

    # Just before clean TTL (599s) -> both retained for debugging.
    clock.advance(599.0)
    assert enforcer.sweep_stopped() == []
    assert be.reclaimed == []

    # At clean TTL (600s) -> clean bot reclaimed, failed bot retained longer.
    clock.advance(1.0)
    assert enforcer.sweep_stopped() == ["mtg-1-ok"]
    assert rt.get("mtg-1-ok").state is RuntimeState.destroyed
    assert rt.get("mtg-2-fail").state is RuntimeState.stopped
    assert be.reclaimed == ["mtg-1-ok"]
    assert be.force_cleaned == []

    # At failed TTL (1800s total) -> failed bot reclaimed too.
    clock.advance(1200.0)
    assert enforcer.sweep_stopped() == ["mtg-2-fail"]
    assert rt.get("mtg-2-fail").state is RuntimeState.destroyed
    assert be.reclaimed == ["mtg-1-ok", "mtg-2-fail"]


def test_recreated_workload_is_never_reclaimed_while_running():
    clock = FakeClock(start=2000.0)
    be = _FakeExitedBackend()
    rt = _rt(clock, be)
    enforcer = Enforcer(rt, clock=clock, stopped_ttl_sec=60.0, failed_ttl_sec=120.0)
    rt.enforcer = enforcer

    rt.create(WorkloadSpec(workloadId="agent-u1-chat", profile="agent", env={}))
    be.running["agent-u1-chat"] = False
    be.exit_codes["agent-u1-chat"] = 0
    assert enforcer.sweep_stopped() == []

    # Recreated before TTL expires -> running again, stopped clock cleared.
    clock.advance(30.0)
    rt.create(WorkloadSpec(workloadId="agent-u1-chat", profile="agent", env={}))
    clock.advance(100.0)
    assert enforcer.sweep_stopped() == []
    assert rt.get("agent-u1-chat").state is RuntimeState.running
    assert be.reclaimed == []


@dataclass
class _Resp:
    status_code: int
    body: dict | None = None
    text: str = ""

    def json(self) -> dict:
        return self.body or {}


def test_docker_cleanup_exited_enforces_state_network_compose_and_nonforce_delete(monkeypatch):
    monkeypatch.setenv("DOCKER_NETWORK", "tina-v012_tina")
    be = DockerBackend()
    calls: list[tuple[str, str]] = []
    inspect_bodies: dict[str, dict] = {
        "tina-mtg-10": {
            "HostConfig": {"NetworkMode": "tina-v012_tina"},
            "Config": {"Labels": {"runtime.managed": "true", "runtime.workload_id": "mtg-10"}},
            "State": {"Running": False, "Status": "exited", "ExitCode": 0},
        },
        "tina-mtg-live": {
            "HostConfig": {"NetworkMode": "tina-v012_tina"},
            "Config": {"Labels": {"runtime.managed": "true"}},
            "State": {"Running": True, "Status": "running"},
        },
        "tina-v012-storage-init-1": {
            "HostConfig": {"NetworkMode": "tina-v012_tina"},
            "Config": {"Labels": {"com.docker.compose.project": "tina-v012"}},
            "State": {"Running": False, "Status": "exited", "ExitCode": 0},
        },
        "fisco-postgres-1": {
            "HostConfig": {"NetworkMode": "fisco_default"},
            "Config": {"Labels": {}},
            "State": {"Running": False, "Status": "exited", "ExitCode": 0},
        },
    }

    def fake_req(method: str, path: str, **kw):
        calls.append((method, path))
        if method == "GET" and path.startswith("/containers/") and path.endswith("/json"):
            cname = path[len("/containers/"):-len("/json")]
            if cname in inspect_bodies:
                return _Resp(200, inspect_bodies[cname])
            return _Resp(404)
        if method == "DELETE":
            return _Resp(204)
        return _Resp(500)

    monkeypatch.setattr(be, "_req", fake_req)

    # Safe exited TINA bot container -> deleted cleanly WITHOUT ?force=true and WITHOUT volume removal.
    assert be.cleanup_exited(WorkloadHandle(id="mtg-10", impl="tina-mtg-10")) is True
    assert ("DELETE", "/containers/tina-mtg-10") in calls

    # Running bot, Compose init container, and foreign-network container -> NEVER deleted.
    assert be.cleanup_exited(WorkloadHandle(id="mtg-live", impl="tina-mtg-live")) is False
    assert be.cleanup_exited(WorkloadHandle(id="storage-init", impl="tina-v012-storage-init-1")) is False
    assert be.cleanup_exited(WorkloadHandle(id="fisco", impl="fisco-postgres-1")) is False
    deletes = [p for m, p in calls if m == "DELETE"]
    assert deletes == ["/containers/tina-mtg-10"]
