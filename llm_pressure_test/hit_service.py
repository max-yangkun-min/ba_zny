from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import logging
import math
import os
import re
import shutil
import statistics
import subprocess
import sys
import time
from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

import httpx


REPO_ROOT = Path(__file__).resolve().parents[1]
SDK_SRC = REPO_ROOT / "agent-kit-python" / "src"
if SDK_SRC.is_dir():
    sys.path.insert(0, str(SDK_SRC))

from blade_agent_kit import BladeAgentClient  # noqa: E402
from blade_agent_kit.events import ChatEnd, SystemError, TurnPatch  # noqa: E402


DEFAULT_SOCKET_WAIT_TIMEOUT_SECS = float(os.environ.get("BLADE_AGENT_SOCKET_WAIT_TIMEOUT_SECS", "10"))
LOCAL_NO_PROXY_HOSTS = ("127.0.0.1", "localhost")


@dataclass(slots=True)
class ProbeSample:
    ts: float
    latency_ms: float


@dataclass(slots=True)
class ResourceSample:
    ts: float
    cpu_pct: float
    rss_kb: float


@dataclass(slots=True)
class WorkerResult:
    worker_id: int
    session_created: bool
    session_id: str | None
    create_ms: float | None
    first_event_ms: float | None
    events_total: int
    turn_patches: int
    tool_patches: int
    status: str
    error: str | None = None


@dataclass(slots=True)
class PreparedWorker:
    worker_id: int
    session_id: str
    create_ms: float


class ManagedProcess:
    def __init__(self, proc: subprocess.Popen[str]) -> None:
        self.proc = proc

    def stop(self, *, timeout: float = 10.0) -> None:
        if self.proc.poll() is not None:
            return
        self.proc.terminate()
        try:
            self.proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait(timeout=5)

    def wait(self, *, timeout: float) -> bool:
        try:
            self.proc.wait(timeout=timeout)
            return True
        except subprocess.TimeoutExpired:
            return False


def _ensure_local_no_proxy() -> None:
    for key in ("NO_PROXY", "no_proxy"):
        current = os.environ.get(key, "")
        entries = [item.strip() for item in current.split(",") if item.strip()]
        for host in LOCAL_NO_PROXY_HOSTS:
            if host not in entries:
                entries.append(host)
        os.environ[key] = ",".join(entries)


def _configure_socket_trace_logging(log_path: Path) -> None:
    log_path.parent.mkdir(parents=True, exist_ok=True)
    formatter = logging.Formatter("%(asctime)s [%(levelname)s] %(name)s: %(message)s")
    handler = logging.FileHandler(log_path, encoding="utf-8")
    handler.setLevel(logging.INFO)
    handler.setFormatter(formatter)
    for logger_name in ("blade_agent_kit._socket", "socketio.client", "engineio.client"):
        logger = logging.getLogger(logger_name)
        logger.setLevel(logging.INFO)
        logger.handlers = [handler]
        logger.propagate = False


def _pyspy_round_path(base_path: Path, round_index: int, rounds: int) -> Path:
    if rounds <= 1:
        return base_path
    return base_path.with_name(f"{base_path.stem}-round{round_index}{base_path.suffix}")


def _start_pyspy(
    *,
    pyspy_binary: str,
    server_pid: int,
    output_path: Path,
    duration_secs: float,
) -> tuple[ManagedProcess, Any, Path]:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    pyspy_stderr_path = output_path.with_suffix(f"{output_path.suffix}.stderr.log")
    pyspy_stderr = pyspy_stderr_path.open("w", encoding="utf-8")
    proc = ManagedProcess(
        subprocess.Popen(
            [
                pyspy_binary,
                "record",
                "--pid",
                str(server_pid),
                "--format",
                "flamegraph",
                "--duration",
                str(max(math.ceil(duration_secs), 1)),
                "-o",
                str(output_path),
            ],
            stdout=subprocess.DEVNULL,
            stderr=pyspy_stderr,
            text=True,
        )
    )
    return proc, pyspy_stderr, pyspy_stderr_path


def _log(message: str) -> None:
    print(f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] {message}", flush=True)


def _quantile(values: list[float], q: float) -> float | None:
    if not values:
        return None
    if len(values) == 1:
        return float(values[0])
    ordered = sorted(values)
    pos = (len(ordered) - 1) * q
    lower = int(pos)
    upper = min(lower + 1, len(ordered) - 1)
    if lower == upper:
        return float(ordered[lower])
    weight = pos - lower
    return float(ordered[lower] * (1 - weight) + ordered[upper] * weight)


def _stats(values: list[float]) -> dict[str, float | int | None]:
    if not values:
        return {"count": 0, "min": None, "p50": None, "p95": None, "max": None, "mean": None}
    return {
        "count": len(values),
        "min": round(min(values), 3),
        "p50": round(_quantile(values, 0.5) or 0.0, 3),
        "p95": round(_quantile(values, 0.95) or 0.0, 3),
        "max": round(max(values), 3),
        "mean": round(statistics.fmean(values), 3),
    }


async def _wait_http_ready(url: str, *, timeout_secs: float = 60.0) -> None:
    deadline = time.monotonic() + timeout_secs
    last_error: str | None = None
    async with httpx.AsyncClient(timeout=5.0, follow_redirects=True) as client:
        while time.monotonic() < deadline:
            try:
                response = await client.get(url)
                response.raise_for_status()
                return
            except Exception as exc:
                last_error = str(exc)
                await asyncio.sleep(0.5)
    raise RuntimeError(f"{url} did not become ready within {timeout_secs}s: {last_error}")


async def _login_mock_user(base_url: str, *, username: str, password: str) -> str:
    login_url = f"{base_url.rstrip('/')}/api/auth/login"
    async with httpx.AsyncClient(timeout=10.0, follow_redirects=True) as client:
        response = await client.get(login_url, params={"next": f"{base_url.rstrip('/')}/bench"})
        response.raise_for_status()
        html = response.text
        import re

        match = re.search(r'name=["\']state["\']\s+value=["\']([^"\']+)["\']', html)
        if match is None:
            raise RuntimeError("failed to parse mock login state from login page")
        state = match.group(1)
        submit = await client.post(
            login_url,
            data={"username": username, "password": password, "state": state},
            follow_redirects=False,
        )
        if submit.status_code not in {302, 303}:
            raise RuntimeError(f"mock login failed: status={submit.status_code}, body={submit.text[:500]}")
        me = await client.get(f"{base_url.rstrip('/')}/api/auth/me")
        me.raise_for_status()
        payload = me.json()
        token = payload.get("token")
        if not isinstance(token, str) or not token.strip():
            raise RuntimeError("mock login succeeded but /api/auth/me did not return token")
        return token


def _sample_process(pid: int) -> ResourceSample | None:
    if pid <= 0:
        return None
    proc = subprocess.run(
        ["ps", "-o", "%cpu=", "-o", "rss=", "-p", str(pid)],
        check=False,
        text=True,
        capture_output=True,
    )
    if proc.returncode != 0:
        return None
    parts = proc.stdout.strip().split()
    if len(parts) < 2:
        return None
    try:
        cpu_pct = float(parts[0])
        rss_kb = float(parts[1])
    except ValueError:
        return None
    return ResourceSample(ts=time.monotonic(), cpu_pct=cpu_pct, rss_kb=rss_kb)


def _extract_port_from_base_url(base_url: str) -> int | None:
    match = re.match(r"^https?://[^:/]+:(\d+)", base_url)
    if match is None:
        return None
    try:
        return int(match.group(1))
    except ValueError:
        return None


def _get_ppid(pid: int) -> int | None:
    proc = subprocess.run(
        ["ps", "-o", "ppid=", "-p", str(pid)],
        check=False,
        text=True,
        capture_output=True,
    )
    if proc.returncode != 0:
        return None
    raw = proc.stdout.strip()
    if not raw:
        return None
    try:
        return int(raw)
    except ValueError:
        return None


def _list_listener_pids(port: int) -> list[int]:
    proc = subprocess.run(
        ["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-t"],
        check=False,
        text=True,
        capture_output=True,
    )
    if proc.returncode != 0:
        return []
    values: list[int] = []
    for line in proc.stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            values.append(int(line))
        except ValueError:
            continue
    return values


def _is_descendant(pid: int, ancestor_pid: int) -> bool:
    current = pid
    seen: set[int] = set()
    while current > 1 and current not in seen:
        seen.add(current)
        if current == ancestor_pid:
            return True
        parent = _get_ppid(current)
        if parent is None:
            return False
        current = parent
    return False


def _resolve_server_pid(base_url: str, requested_pid: int | None) -> int | None:
    if requested_pid is None:
        return None
    port = _extract_port_from_base_url(base_url)
    if port is None:
        return requested_pid
    listener_pids = _list_listener_pids(port)
    if not listener_pids:
        return requested_pid
    descendants = [
        pid for pid in listener_pids if pid != requested_pid and _is_descendant(pid, requested_pid)
    ]
    if descendants:
        return descendants[-1]
    if requested_pid in listener_pids:
        return requested_pid
    return listener_pids[-1]


async def _sample_probe(client: httpx.AsyncClient, base_url: str, endpoint: str) -> ProbeSample | None:
    url = f"{base_url.rstrip('/')}{endpoint}"
    started = time.perf_counter()
    try:
        response = await client.get(url)
        response.raise_for_status()
    except Exception:
        return None
    return ProbeSample(ts=time.monotonic(), latency_ms=(time.perf_counter() - started) * 1000.0)


async def _fetch_docker_client_stats(
    base_url: str,
    token: str,
) -> dict[str, dict[str, float | int]] | None:
    url = f"{base_url.rstrip('/')}/api/health/docker-client-stats"
    headers = {"Authorization": f"Bearer {token}"}
    try:
        async with httpx.AsyncClient(timeout=5.0, headers=headers) as client:
            response = await client.get(url)
            response.raise_for_status()
    except Exception:
        return None
    payload = response.json()
    stats = payload.get("docker_client_stats")
    if not isinstance(stats, dict):
        return None
    normalized: dict[str, dict[str, float | int]] = {}
    for key, value in stats.items():
        if not isinstance(key, str) or not isinstance(value, dict):
            continue
        count = value.get("count")
        total_ms = value.get("total_ms")
        if not isinstance(count, int) or not isinstance(total_ms, (int, float)):
            continue
        normalized[key] = {
            "count": count,
            "total_ms": round(float(total_ms), 3),
        }
    return normalized


async def _fetch_runtime_stats(base_url: str, token: str) -> dict[str, Any] | None:
    url = f"{base_url.rstrip('/')}/api/health/runtime"
    headers = {"Authorization": f"Bearer {token}"}
    try:
        async with httpx.AsyncClient(timeout=5.0, headers=headers) as client:
            response = await client.get(url)
            response.raise_for_status()
    except Exception:
        return None
    payload = response.json()
    if not isinstance(payload, dict):
        return None
    return payload


def _diff_counter_snapshot(
    before: dict[str, dict[str, float | int]] | None,
    after: dict[str, dict[str, float | int]] | None,
) -> dict[str, dict[str, float | int]] | None:
    if before is None or after is None:
        return None
    delta: dict[str, dict[str, float | int]] = {}
    keys = set(before) | set(after)
    for key in sorted(keys):
        before_item = before.get(key, {})
        after_item = after.get(key, {})
        count_delta = int(after_item.get("count", 0)) - int(before_item.get("count", 0))
        total_ms_delta = round(
            float(after_item.get("total_ms", 0.0)) - float(before_item.get("total_ms", 0.0)),
            3,
        )
        if count_delta or total_ms_delta:
            delta[key] = {
                "count": count_delta,
                "total_ms": total_ms_delta,
            }
    return delta


async def _worker_chat(
    *,
    worker_id: int,
    base_url: str,
    token: str,
    model: str,
    prompt: str,
    deadline: float,
    measure_start: float,
    request_timeout_secs: float,
) -> WorkerResult:
    start = time.monotonic()
    async with BladeAgentClient(base_url, token=token) as client:
        try:
            session = await asyncio.wait_for(
                client.create_session(intent=f"pressure worker {worker_id}", model=model),
                timeout=request_timeout_secs,
            )
        except Exception as exc:
            return WorkerResult(
                worker_id=worker_id,
                session_created=False,
                session_id=None,
                create_ms=None,
                first_event_ms=None,
                events_total=0,
                turn_patches=0,
                tool_patches=0,
                status="create_error",
                error=str(exc),
            )

        first_event_ms: float | None = None
        events_total = 0
        turn_patches = 0
        tool_patches = 0
        status = "window_timeout"
        error: str | None = None

        async def consume() -> None:
            nonlocal first_event_ms, events_total, turn_patches, tool_patches, status, error
            try:
                async for event in client.chat(session.id, prompt, model=model):
                    now = time.monotonic()
                    if now > deadline:
                        status = "window_timeout"
                        return
                    if first_event_ms is None:
                        first_event_ms = (now - start) * 1000.0
                    if now < measure_start:
                        continue
                    events_total += 1
                    if isinstance(event, TurnPatch):
                        turn_patches += 1
                        if event.patch_type.startswith("tool"):
                            tool_patches += 1
                    elif isinstance(event, ChatEnd):
                        status = event.status or "chat_end"
                        return
                    elif isinstance(event, SystemError):
                        status = "system_error"
                        error = event.message
                        return
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                status = "error"
                error = str(exc)

        task = asyncio.create_task(consume())
        try:
            await asyncio.wait_for(task, timeout=max(deadline - time.monotonic(), 0.0))
        except asyncio.TimeoutError:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        except Exception:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

        return WorkerResult(
            worker_id=worker_id,
            session_created=True,
            session_id=session.id,
            create_ms=round((time.monotonic() - start) * 1000.0, 3),
            first_event_ms=None if first_event_ms is None else round(first_event_ms, 3),
            events_total=events_total,
            turn_patches=turn_patches,
            tool_patches=tool_patches,
            status=status,
            error=error,
        )


async def _prepare_worker(
    *,
    worker_id: int,
    base_url: str,
    token: str,
    model: str,
    request_timeout_secs: float,
) -> PreparedWorker:
    start = time.monotonic()
    async with BladeAgentClient(base_url, token=token) as client:
        session = await asyncio.wait_for(
            client.create_session(intent=f"pressure worker {worker_id}", model=model),
            timeout=request_timeout_secs,
        )
    return PreparedWorker(
        worker_id=worker_id,
        session_id=session.id,
        create_ms=round((time.monotonic() - start) * 1000.0, 3),
    )


async def _prepare_workers(
    *,
    concurrency: int,
    prepare_concurrency: int,
    base_url: str,
    token: str,
    model: str,
    request_timeout_secs: float,
) -> list[PreparedWorker]:
    semaphore = asyncio.Semaphore(prepare_concurrency)

    async def run(worker_id: int) -> PreparedWorker:
        async with semaphore:
            return await _prepare_worker(
                worker_id=worker_id,
                base_url=base_url,
                token=token,
                model=model,
                request_timeout_secs=request_timeout_secs,
            )

    return await asyncio.gather(*(run(worker_id) for worker_id in range(concurrency)))


async def _wait_session_idle(
    *,
    base_url: str,
    token: str,
    session_id: str,
    timeout_secs: float = 15.0,
) -> None:
    deadline = time.monotonic() + timeout_secs
    last_status = ""
    while time.monotonic() < deadline:
        async with BladeAgentClient(base_url, token=token) as client:
            payload = await client.stop(session_id)
        status = str(payload.get("status") or "").strip()
        last_status = status
        if status in {"idle", "done", "interrupted"}:
            return
        if status in {"stopping", "error"}:
            await asyncio.sleep(0.25)
            continue
        await asyncio.sleep(0.25)
    raise RuntimeError(f"session {session_id} did not become idle in time (last_status={last_status or 'unknown'})")


async def _wait_prepared_workers_idle(
    *,
    prepared_workers: list[PreparedWorker],
    base_url: str,
    token: str,
    stop_concurrency: int = 32,
    timeout_secs: float = 15.0,
) -> None:
    semaphore = asyncio.Semaphore(stop_concurrency)

    async def run(item: PreparedWorker) -> None:
        async with semaphore:
            await _wait_session_idle(
                base_url=base_url,
                token=token,
                session_id=item.session_id,
                timeout_secs=timeout_secs,
            )

    await asyncio.gather(*(run(item) for item in prepared_workers))


async def _worker_chat_existing(
    *,
    worker_id: int,
    session_id: str,
    create_ms: float,
    base_url: str,
    token: str,
    model: str,
    prompt: str,
    deadline: float,
    measure_start: float,
) -> WorkerResult:
    start = time.monotonic()
    async with BladeAgentClient(base_url, token=token) as client:
        first_event_ms: float | None = None
        events_total = 0
        turn_patches = 0
        tool_patches = 0
        status = "window_timeout"
        error: str | None = None

        async def consume() -> None:
            nonlocal first_event_ms, events_total, turn_patches, tool_patches, status, error
            try:
                async for event in client.chat(session_id, prompt, model=model):
                    now = time.monotonic()
                    if now > deadline:
                        status = "window_timeout"
                        return
                    if first_event_ms is None:
                        first_event_ms = (now - start) * 1000.0
                    if now < measure_start:
                        continue
                    events_total += 1
                    if isinstance(event, TurnPatch):
                        turn_patches += 1
                        if event.patch_type.startswith("tool"):
                            tool_patches += 1
                    elif isinstance(event, ChatEnd):
                        status = event.status or "chat_end"
                        return
                    elif isinstance(event, SystemError):
                        status = "system_error"
                        error = event.message
                        return
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                status = "error"
                error = str(exc)

        task = asyncio.create_task(consume())
        try:
            await asyncio.wait_for(task, timeout=max(deadline - time.monotonic(), 0.0))
        except asyncio.TimeoutError:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        except Exception:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

        return WorkerResult(
            worker_id=worker_id,
            session_created=True,
            session_id=session_id,
            create_ms=create_ms,
            first_event_ms=None if first_event_ms is None else round(first_event_ms, 3),
            events_total=events_total,
            turn_patches=turn_patches,
            tool_patches=tool_patches,
            status=status,
            error=error,
        )


async def _monitor_case(
    *,
    base_url: str,
    server_pid: int,
    measure_start: float,
    deadline: float,
    probe_endpoint: str,
) -> tuple[list[ProbeSample], list[ResourceSample]]:
    probe_samples: list[ProbeSample] = []
    resource_samples: list[ResourceSample] = []
    async with httpx.AsyncClient(timeout=5.0) as client:
        while time.monotonic() < deadline:
            probe = await _sample_probe(client, base_url, probe_endpoint)
            resource = _sample_process(server_pid)
            now = time.monotonic()
            if now >= measure_start:
                if probe is not None:
                    probe_samples.append(probe)
                if resource is not None:
                    resource_samples.append(resource)
            await asyncio.sleep(1.0)
    return probe_samples, resource_samples


def _build_round_payload(
    *,
    round_index: int,
    workers: list[WorkerResult],
    probe_samples: list[ProbeSample],
    resource_samples: list[ResourceSample],
) -> dict[str, Any]:
    create_values = [item.create_ms for item in workers if item.create_ms is not None]
    first_event_values = [item.first_event_ms for item in workers if item.first_event_ms is not None]
    health_values = [item.latency_ms for item in probe_samples]
    cpu_values = [item.cpu_pct for item in resource_samples]
    rss_values = [item.rss_kb for item in resource_samples]

    status_counts: dict[str, int] = {}
    for item in workers:
        status_counts[item.status] = status_counts.get(item.status, 0) + 1

    return {
        "round": round_index,
        "session_created_count": sum(1 for item in workers if item.session_created),
        "session_created_ratio": round(sum(1 for item in workers if item.session_created) / len(workers), 6),
        "events_nonzero_count": sum(1 for item in workers if item.events_total > 0),
        "events_nonzero_ratio": round(sum(1 for item in workers if item.events_total > 0) / len(workers), 6),
        "events_total": sum(item.events_total for item in workers),
        "turn_patches_total": sum(item.turn_patches for item in workers),
        "tool_patches_total": sum(item.tool_patches for item in workers),
        "create_ms": _stats([float(v) for v in create_values]),
        "first_event_ms": _stats([float(v) for v in first_event_values]),
        "health_ms": _stats(health_values),
        "cpu_pct": _stats(cpu_values),
        "rss_kb": _stats(rss_values),
        "worker_status_counts": status_counts,
        "workers": [asdict(item) for item in workers],
        "probe_samples": [asdict(item) for item in probe_samples],
        "resource_samples": [asdict(item) for item in resource_samples],
    }


async def _run_round(
    *,
    round_index: int,
    prepared_workers: list[PreparedWorker],
    base_url: str,
    token: str,
    model: str,
    prompt: str,
    warmup_secs: float,
    measure_secs: float,
    probe_endpoint: str,
    server_pid: int,
    docker_client_stats_before: dict[str, int] | None = None,
    docker_client_stats_after: dict[str, int] | None = None,
    runtime_stats_before: dict[str, Any] | None = None,
    runtime_stats_after: dict[str, Any] | None = None,
) -> dict[str, Any]:
    now = time.monotonic()
    measure_start = now + warmup_secs
    deadline = measure_start + measure_secs
    monitor_task = asyncio.create_task(
        _monitor_case(
            base_url=base_url,
            server_pid=server_pid,
            measure_start=measure_start,
            deadline=deadline,
            probe_endpoint=probe_endpoint,
        )
    )
    workers = await asyncio.gather(
        *[
            _worker_chat_existing(
                worker_id=item.worker_id,
                session_id=item.session_id,
                create_ms=item.create_ms,
                base_url=base_url,
                token=token,
                model=model,
                prompt=prompt,
                deadline=deadline,
                measure_start=measure_start,
            )
            for item in prepared_workers
        ]
    )
    probe_samples, resource_samples = await monitor_task
    return _build_round_payload(
        round_index=round_index,
        workers=workers,
        probe_samples=probe_samples,
        resource_samples=resource_samples,
    ) | {
        "docker_client_stats_before": docker_client_stats_before,
        "docker_client_stats_after": docker_client_stats_after,
        "docker_client_stats_delta": _diff_counter_snapshot(
            docker_client_stats_before, docker_client_stats_after
        ),
        "runtime_stats_before": runtime_stats_before,
        "runtime_stats_after": runtime_stats_after,
    }


async def _main_async(args: argparse.Namespace) -> int:
    base_url = args.base_url.rstrip("/")
    resolved_server_pid = _resolve_server_pid(base_url, args.server_pid)
    run_started_at = datetime.now().strftime("%Y%m%d-%H%M%S")
    output_path = Path(
        args.output or (REPO_ROOT / "llm_pressure_test" / "results" / f"hit-service-{run_started_at}.json")
    )
    socket_trace_log_path = output_path.with_suffix(".socket-client.log")
    _configure_socket_trace_logging(socket_trace_log_path)
    _log(f"waiting for health: {base_url}/api/health")
    await _wait_http_ready(f"{base_url}/api/health", timeout_secs=args.ready_timeout_secs)
    _log("health ready")
    token = args.api_key or await _login_mock_user(
        base_url,
        username=args.username,
        password=args.password,
    )
    _log("auth ready")

    pyspy_binary: str | None = None
    pyspy_base_path: Path | None = None
    pyspy_runs: list[dict[str, Any]] = []
    if (args.pyspy_svg or args.server_pid) and resolved_server_pid:
        pyspy_binary = shutil.which("py-spy")
        if not pyspy_binary:
            raise RuntimeError("py-spy not found in PATH")
        if os.geteuid() != 0:
            raise RuntimeError("py-spy recording requires running hit_service.py with sudo on macOS")
        pyspy_base_path = Path(
            args.pyspy_svg
            or (REPO_ROOT / "llm_pressure_test" / "results" / f"hit-service-{run_started_at}-pyspy.svg")
        )

    _log(
        f"starting benchmark: concurrency={args.concurrency} warmup={args.warmup_secs}s "
        f"measure={args.measure_secs}s timeout={args.request_timeout_secs}s rounds={args.rounds} "
        f"prepare_concurrency={args.prepare_concurrency}"
    )
    _log("preparing sessions")
    prepared_workers = await _prepare_workers(
        concurrency=args.concurrency,
        prepare_concurrency=args.prepare_concurrency,
        base_url=base_url,
        token=token,
        model=args.model,
        request_timeout_secs=args.request_timeout_secs,
    )
    _log(f"prepared {len(prepared_workers)} sessions")
    rounds: list[dict[str, Any]] = []
    docker_client_stats_initial = await _fetch_docker_client_stats(base_url, token)
    docker_client_stats_previous = docker_client_stats_initial
    runtime_stats_initial = await _fetch_runtime_stats(base_url, token)
    runtime_stats_previous = runtime_stats_initial
    for round_index in range(1, args.rounds + 1):
        pyspy_proc: ManagedProcess | None = None
        pyspy_stderr_file: Any | None = None
        pyspy_stderr_path: Path | None = None
        pyspy_output_path: Path | None = None
        pyspy_exit_code: int | None = None
        try:
            if pyspy_binary and pyspy_base_path and resolved_server_pid:
                pyspy_output_path = _pyspy_round_path(pyspy_base_path, round_index, args.rounds)
                _log(
                    f"starting py-spy for round {round_index}/{args.rounds}: "
                    f"requested_pid={args.server_pid} resolved_pid={resolved_server_pid} svg={pyspy_output_path}"
                )
                pyspy_proc, pyspy_stderr_file, pyspy_stderr_path = _start_pyspy(
                    pyspy_binary=pyspy_binary,
                    server_pid=resolved_server_pid,
                    output_path=pyspy_output_path,
                    duration_secs=args.warmup_secs + args.measure_secs + args.pyspy_buffer_secs,
                )

            _log(f"starting round {round_index}/{args.rounds}")
            round_payload = await _run_round(
                round_index=round_index,
                prepared_workers=prepared_workers,
                base_url=base_url,
                token=token,
                model=args.model,
                prompt=args.prompt,
                warmup_secs=args.warmup_secs,
                measure_secs=args.measure_secs,
                probe_endpoint=args.probe_endpoint,
                server_pid=resolved_server_pid or 0,
                docker_client_stats_before=docker_client_stats_previous,
                docker_client_stats_after=None,
                runtime_stats_before=runtime_stats_previous,
                runtime_stats_after=None,
            )
            docker_client_stats_current = await _fetch_docker_client_stats(base_url, token)
            round_payload["docker_client_stats_after"] = docker_client_stats_current
            round_payload["docker_client_stats_delta"] = _diff_counter_snapshot(
                docker_client_stats_previous, docker_client_stats_current
            )
            docker_client_stats_previous = docker_client_stats_current
            runtime_stats_current = await _fetch_runtime_stats(base_url, token)
            round_payload["runtime_stats_after"] = runtime_stats_current
            runtime_stats_previous = runtime_stats_current
            rounds.append(round_payload)
            _log(
                f"finished round {round_index}: events_nonzero_ratio={round_payload['events_nonzero_ratio']} "
                f"health_p95_ms={round_payload['health_ms']['p95']} "
                f"fd_count={None if runtime_stats_current is None else runtime_stats_current.get('fd_count')} "
                f"threads={None if runtime_stats_current is None else runtime_stats_current.get('thread_count')}"
            )
            if round_index < args.rounds:
                _log(f"waiting for sessions to become idle after round {round_index}")
                await _wait_prepared_workers_idle(
                    prepared_workers=prepared_workers,
                    base_url=base_url,
                    token=token,
                )
        finally:
            if pyspy_proc is not None:
                wait_timeout = max(args.pyspy_buffer_secs + 3.0, 3.0)
                _log(f"waiting for py-spy round {round_index} to flush output for up to {wait_timeout:.1f}s")
                finished = pyspy_proc.wait(timeout=wait_timeout)
                if not finished:
                    _log(f"py-spy round {round_index} did not exit in time, terminating it")
                    pyspy_proc.stop()
                pyspy_exit_code = pyspy_proc.proc.returncode
                _log(f"py-spy round {round_index} exited with code={pyspy_exit_code}")
            if pyspy_stderr_file is not None:
                pyspy_stderr_file.close()
            pyspy_runs.append(
                {
                    "round": round_index,
                    "svg": None if pyspy_output_path is None else str(pyspy_output_path),
                    "stderr": None if pyspy_stderr_path is None else str(pyspy_stderr_path),
                    "exit_code": pyspy_exit_code,
                }
            )

    payload = {
        "base_url": base_url,
        "concurrency": args.concurrency,
        "prepare_concurrency": args.prepare_concurrency,
        "model": args.model,
        "socket_wait_timeout_secs": DEFAULT_SOCKET_WAIT_TIMEOUT_SECS,
        "warmup_secs": args.warmup_secs,
        "measure_secs": args.measure_secs,
        "rounds_requested": args.rounds,
        "server_pid": args.server_pid,
        "resolved_server_pid": resolved_server_pid,
        "pyspy_svg": None if pyspy_base_path is None else str(pyspy_base_path),
        "pyspy_runs": pyspy_runs,
        "socket_trace_log": str(socket_trace_log_path),
        "docker_client_stats_before": docker_client_stats_initial,
        "docker_client_stats_after": docker_client_stats_previous,
        "docker_client_stats_delta": _diff_counter_snapshot(
            docker_client_stats_initial, docker_client_stats_previous
        ),
        "runtime_stats_before": runtime_stats_initial,
        "runtime_stats_after": runtime_stats_previous,
        "prepared_sessions": [asdict(item) for item in prepared_workers],
        "rounds": rounds,
    }

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    _log(f"result written: {output_path}")
    round_summaries = [
        {
            "round": round_payload["round"],
            "events_nonzero_ratio": round_payload["events_nonzero_ratio"],
            "health_p95_ms": round_payload["health_ms"]["p95"],
        }
        for round_payload in rounds
    ]
    print(
        json.dumps(
            {
                "output": str(output_path),
                "rounds": round_summaries,
            },
            ensure_ascii=False,
        )
    )
    return 0


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Hit an already running Blade Agent service with fixed concurrency.")
    parser.add_argument("--base-url", required=True, help="Target service base URL, e.g. http://127.0.0.1:8030")
    parser.add_argument("--concurrency", type=int, required=True, help="Concurrent workers to run.")
    parser.add_argument(
        "--prepare-concurrency",
        type=int,
        default=50,
        help="Concurrent session creations during the prepare phase.",
    )
    parser.add_argument("--api-key", default=None, help="Optional bearer token/API key. If set, skip login flow.")
    parser.add_argument("--model", default="mock-tool-call-writer")
    parser.add_argument("--prompt", default="请继续完成当前任务。")
    parser.add_argument("--rounds", type=int, default=1, help="How many consecutive chat rounds to run on the same sessions.")
    parser.add_argument("--warmup-secs", type=float, default=10.0)
    parser.add_argument("--measure-secs", type=float, default=20.0)
    parser.add_argument("--request-timeout-secs", type=float, default=120.0)
    parser.add_argument("--ready-timeout-secs", type=float, default=60.0)
    parser.add_argument("--probe-endpoint", default="/api/health")
    parser.add_argument("--username", default="wangcongwu")
    parser.add_argument("--password", default="wangcongwu")
    parser.add_argument("--server-pid", type=int, default=None, help="Optional target server pid for cpu/rss sampling.")
    parser.add_argument("--pyspy-svg", default=None, help="Optional flamegraph svg output path. Requires --server-pid and sudo.")
    parser.add_argument("--pyspy-buffer-secs", type=float, default=5.0)
    parser.add_argument("--output", default=None, help="Write full JSON result to this path.")
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error("--rounds must be >= 1")
    if args.prepare_concurrency < 1:
        parser.error("--prepare-concurrency must be >= 1")
    return args


def main() -> int:
    _ensure_local_no_proxy()
    return asyncio.run(_main_async(_parse_args()))


if __name__ == "__main__":
    raise SystemExit(main())
