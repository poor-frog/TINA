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
            "Id": "cid-mtg-10",
            "HostConfig": {"NetworkMode": "tina-v012_tina"},
            "Config": {"Labels": {"runtime.managed": "true", "runtime.workload_id": "mtg-10"}},
            "State": {"Running": False, "Status": "exited", "ExitCode": 0},
        },
        "tina-mtg-created": {
            "Id": "cid-mtg-created",
            "HostConfig": {"NetworkMode": "tina-v012_tina"},
            "Config": {"Labels": {"runtime.managed": "true", "runtime.workload_id": "mtg-created"}},
            "State": {"Running": False, "Status": "created", "ExitCode": 0},
        },
        "tina-mtg-unlabeled": {
            "Id": "cid-mtg-unlabeled",
            "HostConfig": {"NetworkMode": "tina-v012_tina"},
            "Config": {"Labels": {}},
            "State": {"Running": False, "Status": "exited", "ExitCode": 0},
        },
        "tina-mtg-wrong-id": {
            "Id": "cid-mtg-wrong-id",
            "HostConfig": {"NetworkMode": "tina-v012_tina"},
            "Config": {"Labels": {"runtime.managed": "true", "runtime.workload_id": "other-bot"}},
            "State": {"Running": False, "Status": "exited", "ExitCode": 0},
        },
        "tina-mtg-live": {
            "Id": "cid-mtg-live",
            "HostConfig": {"NetworkMode": "tina-v012_tina"},
            "Config": {"Labels": {"runtime.managed": "true", "runtime.workload_id": "mtg-live"}},
            "State": {"Running": True, "Status": "running"},
        },
        "tina-v012-storage-init-1": {
            "Id": "cid-storage-init",
            "HostConfig": {"NetworkMode": "tina-v012_tina"},
            "Config": {"Labels": {"com.docker.compose.project": "tina-v012"}},
            "State": {"Running": False, "Status": "exited", "ExitCode": 0},
        },
        "fisco-postgres-1": {
            "Id": "cid-fisco",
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

    # Safe exited TINA bot container -> deleted cleanly by immutable ID WITHOUT ?force=true.
    assert be.cleanup_exited(WorkloadHandle(id="mtg-10", impl="tina-mtg-10")) is True
    assert ("DELETE", "/containers/cid-mtg-10") in calls

    # Created, unlabeled, wrong-workload-id, running, Compose init, and foreign-network -> NEVER deleted.
    assert be.cleanup_exited(WorkloadHandle(id="mtg-created", impl="tina-mtg-created")) is False
    assert be.cleanup_exited(WorkloadHandle(id="mtg-unlabeled", impl="tina-mtg-unlabeled")) is False
    assert be.cleanup_exited(WorkloadHandle(id="mtg-wrong-id", impl="tina-mtg-wrong-id")) is False
    assert be.cleanup_exited(WorkloadHandle(id="mtg-live", impl="tina-mtg-live")) is False
    assert be.cleanup_exited(WorkloadHandle(id="storage-init", impl="tina-v012-storage-init-1")) is False
    assert be.cleanup_exited(WorkloadHandle(id="fisco", impl="fisco-postgres-1")) is False
    deletes = [p for m, p in calls if m == "DELETE"]
    assert deletes == ["/containers/cid-mtg-10"]


def test_reclaim_stopped_skips_backends_without_cleanup_exited():
    class _NoSafeCleanupBackend:
        name = "ecs"
        cleaned = False

        def start(self, workload_id: str, runnable, env, resources=None) -> WorkloadHandle:
            return WorkloadHandle(id=workload_id, impl=workload_id)

        def exit_code(self, h: WorkloadHandle) -> Optional[int]:
            return 0

        def terminate(self, h: WorkloadHandle) -> None:
            pass

        def kill(self, h: WorkloadHandle) -> None:
            pass

        def cleanup(self, h: WorkloadHandle) -> None:
            self.cleaned = True

    clock = FakeClock(start=1000.0)
    be = _NoSafeCleanupBackend()
    rt = _rt(clock, be)  # type: ignore[arg-type]
    rt.create(WorkloadSpec(workloadId="ecs-task-1", profile="meeting-bot", env={}))
    assert rt.get("ecs-task-1").state is RuntimeState.stopped
    assert rt.reclaim_stopped("ecs-task-1") is False
    assert be.cleaned is False
    assert rt.get("ecs-task-1").state is RuntimeState.stopped


def test_sweep_stopped_continues_past_failing_workload():
    class _FlakyRuntime:
        def __init__(self, inner):
            self._inner = inner

        @property
        def store(self):
            return self._inner.store

        def get(self, wid: str):
            return self._inner.get(wid)

        def reclaim_stopped(self, wid: str):
            if wid == "poison":
                raise RuntimeError("socket timeout")
            return self._inner.reclaim_stopped(wid)

    clock = FakeClock(start=1000.0)
    rt = _rt(clock, _FakeExitedBackend())
    rt.create(WorkloadSpec(workloadId="poison", profile="meeting-bot", env={}))
    rt.create(WorkloadSpec(workloadId="good", profile="meeting-bot", env={}))
    rt.stop("poison")
    rt.stop("good")
    enf = Enforcer(_FlakyRuntime(rt), clock=clock, stopped_ttl_sec=60.0)
    assert enf.sweep_stopped() == []
    clock.advance(61.0)
    assert enf.sweep_stopped() == ["good"]


def test_optional_ttl_sec_rejects_non_finite_values(monkeypatch):
    from runtime_kernel.__main__ import _optional_ttl_sec
    for bad in ("nan", "inf", "-inf"):
        monkeypatch.setenv("TINA_TEST_TTL", bad)
        assert _optional_ttl_sec("TINA_TEST_TTL", 600.0) == 600.0


def test_reclaim_stopped_and_destroy_do_not_lie_when_backend_find_raises():
    import pytest

    class _FailingFindBackend(_FakeExitedBackend):
        def __init__(self) -> None:
            super().__init__()
            self.fail_find = False

        def find(self, workload_id: str) -> Optional[WorkloadHandle]:
            if self.fail_find:
                raise RuntimeError("docker socket timeout")
            return WorkloadHandle(id=workload_id, impl=f"tina-{workload_id}")

    clock = FakeClock(start=1000.0)
    be = _FailingFindBackend()
    rt = _rt(clock, be)
    rt.create(WorkloadSpec(workloadId="mtg-find-err", profile="meeting-bot", env={}))
    rt.stop("mtg-find-err")
    # Simulate lost handle after runtime restart + transient Docker find() error.
    rt._handles.pop("mtg-find-err", None)
    be.fail_find = True
    assert rt.reclaim_stopped("mtg-find-err") is False
    assert rt.get("mtg-find-err").state is RuntimeState.stopped
    with pytest.raises(RuntimeError, match="docker socket timeout"):
        rt.destroy("mtg-find-err")
    assert rt.get("mtg-find-err").state is RuntimeState.stopped


def test_sweep_continues_past_poison_workload_and_preserves_concurrent_respawn():
    class _PoisonRuntime:
        def __init__(self, inner):
            self._inner = inner

        @property
        def store(self):
            return self._inner.store

        @property
        def profiles(self):
            return self._inner.profiles

        def get(self, wid: str):
            if wid == "poison-get":
                raise RuntimeError("transient inspect failure")
            return self._inner.get(wid)

        def stop(self, wid: str, reason: StopReason = StopReason.stopped):
            if wid == "poison-stop":
                raise RuntimeError("transient stop failure")
            return self._inner.stop(wid, reason=reason)

    clock = FakeClock(start=1000.0)
    be = _FakeExitedBackend()
    rt = _rt(clock, be)
    enf = Enforcer(_PoisonRuntime(rt), clock=clock, stopped_ttl_sec=60.0)
    rt.enforcer = enf

    for wid in ("poison-get", "poison-stop", "good-idle"):
        rt.create(WorkloadSpec(workloadId=wid, profile="agent", env={}))
    clock.advance(61.0)
    assert enf.sweep() == ["good-idle"]
    assert rt.get("good-idle").state is RuntimeState.stopped


def test_concurrent_create_at_quota_cap_does_not_deadlock():
    import threading

    clock = FakeClock(start=1000.0)
    be = _FakeExitedBackend()
    rt = Runtime(
        backend=be,
        profiles=ProfileRegistry({"agent": Profile(name="agent", runnable=Runnable(image="tina/agent:dev"))}),
        clock=clock,
        owner_quota=2,
    )
    rt.create(WorkloadSpec(workloadId="exited-1", profile="agent", env={"TINA_OWNER": "u1"}))
    rt.create(WorkloadSpec(workloadId="live-1", profile="agent", env={"TINA_OWNER": "u1"}))
    be.running["exited-1"] = False
    be.exit_codes["exited-1"] = 0

    results: list[str] = []
    errors: list[Exception] = []

    def spawn(wid: str) -> None:
        try:
            st = rt.create(WorkloadSpec(workloadId=wid, profile="agent", env={"TINA_OWNER": "u1"}))
            results.append(st.workloadId)
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)

    t1 = threading.Thread(target=spawn, args=("new-a",))
    t2 = threading.Thread(target=spawn, args=("new-b",))
    t1.start(); t2.start()
    t1.join(timeout=5); t2.join(timeout=5)
    assert not t1.is_alive() and not t2.is_alive(), "concurrent create() at quota cap deadlocked"
    assert len(results) >= 1
    assert rt.get("exited-1").state is RuntimeState.stopped
