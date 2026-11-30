from __future__ import annotations

import contextlib
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import time

import pytest


REPO_ROOT = Path(__file__).resolve().parents[1]
APP_LOCALHOST_NGINX_CONFIG = (
    REPO_ROOT / "docker" / "nginx" / "app-localhost.conf.example"
)
RUNTIME_NGINX_TEMPLATE = REPO_ROOT / "docker" / "runtime" / "nginx.conf.template"
RUNTIME_GO_ROUTES = REPO_ROOT / "docker" / "runtime" / "blade-agent-go-routes.conf"
RUNTIME_GO_ROUTE_MAPS = (
    REPO_ROOT / "docker" / "runtime" / "blade-agent-go-route-maps.conf"
)
RUNTIME_PROXY_CONFIG = REPO_ROOT / "docker" / "runtime" / "blade-agent-proxy.conf"
RUNTIME_ENTRYPOINT = REPO_ROOT / "docker" / "runtime" / "entrypoint.sh"
RUNTIME_HEALTHCHECK = REPO_ROOT / "docker" / "runtime" / "healthcheck.sh"
START_SERVER = REPO_ROOT / "start_server.sh"
ROUTE_OWNERSHIP_CASES = json.loads(
    (REPO_ROOT / "ba/internal/server/testdata/route_ownership.json").read_text(
        encoding="utf-8"
    )
)


def test_runtime_nginx_lets_go_route_regexes_own_api() -> None:
    """`/api/` must stay a plain prefix, or the Go cutover stops working.

    `ba routes --nginx` emits one regex location per migrated route into the
    include before `location /api/`. nginx ranks a `^~` prefix above *every*
    regex, so a `^~ /api/` sends all of them back to Python at once: paths
    Python still serves look healthy, paths it dropped answer 404, and nothing
    in the logs says which backend should have answered.

    Dropping the modifier makes the prefix outranked by regexes instead, so the
    same defect reappears the moment an unrelated regex claims a Go-owned
    API path. Stateful Python routes may have their own narrow locations.
    """
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")

    server = _location_block(template, "    server {")
    assert "location /api/ {" in server

    samples = [
        "/api/version",
        "/api/user/preferences/ui.hide_todo",
        "/api/.agents/file",
        "/api/internal/bridge",
    ]
    regex_openers = [
        line.strip()
        for line in server.splitlines()
        if line.strip().startswith("location ~")
    ]
    assert regex_openers, "模板不再有任何 regex location，断言需要重写"
    for opener in regex_openers:
        expression = opener[len("location ~") :].strip().rstrip("{").strip()
        pattern = re.compile(_nginx_regex_to_python(expression))
        for sample in samples:
            assert not pattern.search(sample), f"{opener} 会抢走 {sample}"

    assert "location ^~ /api/ {" not in template
    assert "location ^~ /api/internal/ { return 404; }" in template


def test_runtime_image_uses_supervised_entrypoint_and_healthcheck() -> None:
    for dockerfile in (
        REPO_ROOT / "cicd" / "Dockerfile",
        REPO_ROOT / "cicd" / "Dockerfile.release",
    ):
        content = dockerfile.read_text(encoding="utf-8")
        assert 'ENTRYPOINT ["/app/docker/runtime/entrypoint.sh"]' in content
        assert "HEALTHCHECK" in content
        assert 'CMD ["/app/docker/runtime/healthcheck.sh"]' in content
        assert 'CMD ["blade-agent"]' not in content

    entrypoint = RUNTIME_ENTRYPOINT.read_text(encoding="utf-8")
    assert 'if (($# > 0)); then\n    exec "$@"' in entrypoint
    assert "trap 'handle_signal 143' TERM" in entrypoint
    assert "max_worker_restarts=" in entrypoint
    assert "http_worker_pids[exited_index]=" in entrypoint
    assert "--host 127.0.0.1" in entrypoint

    healthcheck = RUNTIME_HEALTHCHECK.read_text(encoding="utf-8")
    assert "BLADE_AGENT_HEALTHCHECK_URL" in healthcheck
    assert "http://127.0.0.1:$public_port/api/health" in healthcheck
    assert "urls=(" not in healthcheck


def _write_executable(path: Path, content: str) -> None:
    path.write_text(content, encoding="utf-8")
    path.chmod(0o755)


def _signal_script(source: Path, target: Path, *, readiness: str) -> Path:
    """Stub network readiness for fake daemons, leaving supervision unchanged."""
    text = source.read_text(encoding="utf-8")
    if source == RUNTIME_ENTRYPOINT:
        start = text.index("wait_for_port() {")
        end = text.index('\necho "blade-agent entrypoint: starting Go service', start)
        text = text[:start] + 'wait_for_port() { return 0; }\n' + text[end:]
    else:
        text = text.replace('(exec 3<>/dev/tcp/127.0.0.1/18021) 2>/dev/null', readiness)
    _write_executable(target, text)
    return target


def _fake_runtime_env(tmp_path: Path) -> tuple[dict[str, str], Path]:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    state_dir = tmp_path / "state"
    state_dir.mkdir()
    template = tmp_path / "nginx.conf.template"
    template.write_text(
        "listen ${BLADE_AGENT_PORT}; upstream ${BLADE_AGENT_INTERNAL_PORT}; "
        'root "${FRONTEND_DIST_DIR}";\n',
        encoding="utf-8",
    )
    frontend_dist = tmp_path / "frontend dist"
    frontend_dist.mkdir()
    (frontend_dist / "index.html").write_text("app", encoding="utf-8")
    # 入口脚本现在要求静态目录存在（Swagger UI 由 nginx 直接读盘）。默认值指向
    # 镜像内路径，进程测试跑在宿主机上不存在，所以这里给一份临时目录。
    static_dir = tmp_path / "static"
    static_dir.mkdir()
    (static_dir / "swagger-ui").mkdir()

    _write_executable(
        bin_dir / "envsubst",
        """#!/usr/bin/env bash
sed -e "s/\\${BLADE_AGENT_PORT}/${BLADE_AGENT_PORT}/g" \\
    -e "s/\\${BLADE_AGENT_INTERNAL_PORT}/${BLADE_AGENT_INTERNAL_PORT}/g" \\
    -e "s|\\${FRONTEND_DIST_DIR}|${FRONTEND_DIST_DIR}|g" \\
    -e "s|\\${BLADE_AGENT_STATIC_DIR}|${BLADE_AGENT_STATIC_DIR}|g"
""",
    )
    _write_executable(
        bin_dir / "python",
        """#!/usr/bin/env bash
[[ "$BLADE_AGENT_WORKER_ID" == 0 && "$1" == "-c" && "$2" == *migrate_database* ]] || exit 64
trap 'touch "$FAKE_STATE/migration.term"; exit 0' TERM
touch "$FAKE_STATE/migration.started"
if [[ -n "${FAKE_HOLD_MIGRATION:-}" ]]; then
    while [[ ! -f "$FAKE_STATE/migration.release" ]]; do sleep 0.01; done
fi
exit "${FAKE_MIGRATION_EXIT_STATUS:-0}"
""",
    )
    _write_executable(
        bin_dir / "nginx",
        """#!/usr/bin/env bash
for arg in "$@"; do
    [[ "$arg" == "-t" ]] && exit 0
done
if [[ -n "${FAKE_NGINX_EXIT_STATUS:-}" ]]; then
    echo ready >"$FAKE_STATE/nginx.ready"
    for _ in {1..100}; do
        [[ -f "$FAKE_STATE/uvicorn.ready" ]] && break
        sleep 0.01
    done
    exit "$FAKE_NGINX_EXIT_STATUS"
fi
trap 'echo term >"$FAKE_STATE/nginx.term"; exit 0' TERM INT QUIT
echo ready >"$FAKE_STATE/nginx.ready"
while :; do sleep 0.05; done
""",
    )
    _write_executable(
        bin_dir / "uvicorn",
        """#!/usr/bin/env bash
[[ "${FAKE_EARLY_EXIT:-}" != uvicorn ]] || exit 23
trap 'echo term >"$FAKE_STATE/uvicorn.term"; exit 0' TERM INT QUIT
for ((i = 1; i <= $#; i++)); do
    if [[ "${!i}" == "--port" ]]; then
        j=$((i + 1))
        echo "${!j}" >>"$FAKE_STATE/uvicorn.ports"
    fi
done
if [[ -n "${FAKE_UVICORN_EXIT_STATUS:-}" && ! -f "$FAKE_STATE/uvicorn.failed" ]]; then
    echo "$$" >"$FAKE_STATE/uvicorn.failed"
    echo ready >"$FAKE_STATE/uvicorn.ready"
    while [[ ! -f "$FAKE_STATE/nginx.ready" ]]; do sleep 0.01; done
    exit "$FAKE_UVICORN_EXIT_STATUS"
fi
echo "$$" >"$FAKE_STATE/uvicorn.pid"
echo ready >"$FAKE_STATE/uvicorn.ready"
while :; do sleep 0.05; done
""",
    )
    _write_executable(
        bin_dir / "ba",
        """#!/usr/bin/env bash
[[ "${FAKE_EARLY_EXIT:-}" != ba ]] || exit 23
if [[ -n "${FAKE_BA_EXIT_STATUS:-}" ]]; then
    while [[ ! -f "$FAKE_STATE/nginx.ready" ]]; do sleep 0.01; done
    exit "$FAKE_BA_EXIT_STATUS"
fi
trap 'echo term >\"$FAKE_STATE/ba.term\"; exit 0' TERM INT QUIT
echo ready >\"$FAKE_STATE/ba.ready\"
while :; do sleep 0.05; done
""",
    )

    env = os.environ.copy()
    env.update(
        {
            "PATH": f"{bin_dir}:{env['PATH']}",
            "FAKE_STATE": str(state_dir),
            "BLADE_NGINX_TEMPLATE_PATH": str(template),
            "BLADE_NGINX_CONFIG_PATH": str(tmp_path / "nginx.conf"),
            "BLADE_AGENT_PORT": "18080",
            "BLADE_AGENT_INTERNAL_PORT": "18090",
            "FRONTEND_DIST_DIR": str(frontend_dist),
            "BLADE_AGENT_STATIC_DIR": str(static_dir),
        }
    )
    return env, state_dir


def _wait_for_files(paths: list[Path], timeout: float = 3.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if all(path.exists() for path in paths):
            return
        time.sleep(0.02)
    missing = [str(path) for path in paths if not path.exists()]
    raise AssertionError(f"timed out waiting for files: {missing}")


_START_SERVER_SIGNAL_CASES = [
    (signal.SIGTERM, 143),
    (signal.SIGINT, 130),
]
if (sighup := getattr(signal, "SIGHUP", None)) is not None:
    _START_SERVER_SIGNAL_CASES.append((sighup, 129))


@pytest.mark.process
@pytest.mark.parametrize(
    ("shutdown_signal", "expected_status"), _START_SERVER_SIGNAL_CASES
)
def test_start_server_forwards_signal_to_wrapper_descendants(
    tmp_path: Path, shutdown_signal: signal.Signals, expected_status: int
) -> None:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    state_dir = tmp_path / "state"
    state_dir.mkdir()
    _write_executable(bin_dir / "make", "#!/usr/bin/env bash\nexit 0\n")
    _write_executable(
        bin_dir / "docker", '#!/usr/bin/env bash\n[ "$1" = exec ] && echo PONG\nexit 0\n'
    )
    wrapper = """#!/usr/bin/env bash
name=$(basename "$0")
if [[ "$*" == *"./ba/cmd/runner"* ]]; then name=runner; fi
(
    trap 'echo term >"$FAKE_STATE/$name.child.term"; exit 0' TERM INT QUIT
    echo "$BASHPID" >"$FAKE_STATE/$name.child.pid"
    echo ready >"$FAKE_STATE/$name.child.ready"
    while :; do sleep 0.05; done
) &
child=$!
echo "$BASHPID" >"$FAKE_STATE/$name.wrapper.pid"
wait "$child"
"""
    _write_executable(bin_dir / "uv", wrapper)
    _write_executable(bin_dir / "go", wrapper)
    env = os.environ.copy()
    env.update(
        {
            "PATH": f"{bin_dir}:{env['PATH']}",
            "FAKE_STATE": str(state_dir),
            "BLADE_AGENT_PORT": "18080",
            "BLADE_AGENT_INTERNAL_PORT": "18081",
        }
    )
    script = _signal_script(START_SERVER, tmp_path / "start_server.sh", readiness='[[ -f "$FAKE_STATE/go.child.ready" ]]')
    process = subprocess.Popen(
        [str(script)],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        _wait_for_files([state_dir / f"{name}.child.ready" for name in ("uv", "go", "runner")])
        process.send_signal(shutdown_signal)
        process.communicate(timeout=5)
        _wait_for_files([state_dir / f"{name}.child.term" for name in ("uv", "go", "runner")])
    finally:
        if process.poll() is None:
            process.kill()
            process.communicate(timeout=1)

    assert process.returncode == expected_status


@pytest.mark.process
def test_runtime_healthcheck_only_probes_its_configured_role(tmp_path: Path) -> None:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    calls = tmp_path / "curl.calls"
    _write_executable(
        bin_dir / "curl",
        """#!/usr/bin/env bash
url="${!#}"
echo "$url" >>"$FAKE_CURL_CALLS"
[[ "$url" == "$FAKE_HEALTHY_URL" ]]
""",
    )
    env = os.environ.copy()
    env.update(
        {
            "PATH": f"{bin_dir}:{env['PATH']}",
            "FAKE_CURL_CALLS": str(calls),
            "FAKE_HEALTHY_URL": "http://127.0.0.1:80/api/health",
            "BLADE_AGENT_PORT": "8020",
        }
    )

    completed = subprocess.run(
        [str(RUNTIME_HEALTHCHECK)], env=env, timeout=5, check=False
    )

    assert completed.returncode != 0
    assert calls.read_text(encoding="utf-8").splitlines() == [
        "http://127.0.0.1:8020/api/health",
    ]


@pytest.mark.process
@pytest.mark.parametrize("port_name", ["BLADE_AGENT_PORT", "BLADE_AGENT_INTERNAL_PORT"])
@pytest.mark.parametrize("reserved_port", ["18021", "018021"])
def test_runtime_entrypoint_rejects_reserved_go_port(
    tmp_path: Path, port_name: str, reserved_port: str
) -> None:
    env, _ = _fake_runtime_env(tmp_path)
    env[port_name] = reserved_port

    completed = subprocess.run(
        [str(RUNTIME_ENTRYPOINT)], env=env, text=True, capture_output=True, timeout=5
    )

    assert completed.returncode == 64
    assert (
        "must differ from Go port 18021" in completed.stderr
        or "must be an integer between 1 and 65535" in completed.stderr
    )


@pytest.mark.process
@pytest.mark.parametrize("outcome", ["success", "failure", "term"])
def test_runtime_migration_is_a_startup_barrier(tmp_path: Path, outcome: str) -> None:
    env, state = _fake_runtime_env(tmp_path)
    env["FAKE_HOLD_MIGRATION"] = "1"
    if outcome == "failure":
        env["FAKE_MIGRATION_EXIT_STATUS"] = "42"
    script = _signal_script(RUNTIME_ENTRYPOINT, tmp_path / "entrypoint.sh", readiness="")
    process = subprocess.Popen(
        [str(script)], env=env, start_new_session=True, stderr=subprocess.PIPE, text=True
    )
    services = [state / f"{name}.ready" for name in ("ba", "uvicorn", "nginx")]
    try:
        _wait_for_files([state / "migration.started"])
        assert not any(path.exists() for path in services)
        if outcome != "term":
            (state / "migration.release").touch()
        if outcome == "success":
            _wait_for_files(services)
        if outcome != "failure":
            process.terminate()
        _, stderr = process.communicate(timeout=5)
        assert process.returncode == (42 if outcome == "failure" else 143), stderr
        if outcome != "success":
            assert not any(path.exists() for path in services)
        if outcome == "term":
            assert (state / "migration.term").exists()
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            process.communicate(timeout=5)


@pytest.mark.process
@pytest.mark.parametrize(("child", "service"), [("ba", "Go service"), ("uvicorn", "uvicorn worker 0")])
def test_runtime_fails_early_when_child_exits_before_listening(
    tmp_path: Path, child: str, service: str
) -> None:
    env, state = _fake_runtime_env(tmp_path)
    env["FAKE_EARLY_EXIT"] = child
    script = tmp_path / "entrypoint.sh"
    body = RUNTIME_ENTRYPOINT.read_text(encoding="utf-8")
    _write_executable(script, body.replace(
        '(exec 3<>/dev/tcp/127.0.0.1/"$port") 2>/dev/null',
        '[[ "$port" == 18021 && -f "$FAKE_STATE/ba.ready" ]]',
    ))
    completed = subprocess.run([str(script)], env=env, capture_output=True, text=True, timeout=5)
    assert completed.returncode == 1
    assert f"{service} exited before listening" in completed.stderr
    assert "(exit 23)" in completed.stderr
    assert not (state / "nginx.ready").exists()


@pytest.mark.process
@pytest.mark.parametrize(
    ("exit_env", "exit_status", "terminated_process"),
    [
        ("FAKE_BA_EXIT_STATUS", 23, "uvicorn"),
        ("FAKE_NGINX_EXIT_STATUS", 24, "uvicorn"),
    ],
)
def test_runtime_entrypoint_exits_when_either_child_exits(
    tmp_path: Path,
    exit_env: str,
    exit_status: int,
    terminated_process: str,
) -> None:
    env, state_dir = _fake_runtime_env(tmp_path)
    env[exit_env] = str(exit_status)
    script = _signal_script(RUNTIME_ENTRYPOINT, tmp_path / "entrypoint.sh", readiness="")

    completed = subprocess.run(
        [str(script)],
        env=env,
        text=True,
        capture_output=True,
        timeout=5,
        check=False,
    )

    assert completed.returncode == 1
    assert (state_dir / f"{terminated_process}.term").is_file()


@pytest.mark.process
def test_runtime_entrypoint_forwards_term_to_both_children(tmp_path: Path) -> None:
    env, state_dir = _fake_runtime_env(tmp_path)
    script = _signal_script(RUNTIME_ENTRYPOINT, tmp_path / "entrypoint.sh", readiness="")
    process = subprocess.Popen(
        [str(script)],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        _wait_for_files([state_dir / "uvicorn.ready", state_dir / "nginx.ready"])
        process.send_signal(signal.SIGTERM)
        process.communicate(timeout=5)
    finally:
        if process.poll() is None:
            process.kill()
            process.communicate(timeout=1)

    assert process.returncode == 143
    assert (state_dir / "uvicorn.term").is_file()
    assert (state_dir / "nginx.term").is_file()


def _location_block(config: str, opener: str) -> str:
    """截出以 opener 开头、到配对的 `}` 为止的一个 location 块。"""
    start = config.index(opener)
    depth = 0
    for idx in range(start, len(config)):
        char = config[idx]
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return config[start : idx + 1]
    raise AssertionError(f"location 块没有闭合: {opener}")


def _nginx_regex_to_python(pattern: str) -> str:
    """把 nginx PCRE 的命名捕获写成 Python re 认的写法。

    nginx 用 `(?<name>...)`，Python 只认 `(?P<name>...)`。不改的话，任何带命名
    捕获的 location 都会让这里抛 re.error，而不是悄悄选错 owner。
    """
    return re.sub(r"\(\?<([A-Za-z_][A-Za-z0-9_]*)>", r"(?P<\1>", pattern)


def _nginx_request_owner(config: str, method: str, uri: str) -> str:
    """Select from shipped flat locations/maps, without starting nginx.

    Only the location/map syntax used by these configs is needed here. Keep the
    query raw: nginx's conservative q map intentionally differs from Go's
    decoded, last-value query handling for encoded and repeated parameters.
    """
    path, _, args = uri.partition("?")
    locations = []
    for match in re.finditer(
        r"(?m)^[ \t]*location[ \t]+(?:(=|\^~|~\*|~)[ \t]+)?"
        r"([^{}\n]+?)[ \t]*\{",
        config,
    ):
        modifier, pattern = match.group(1), match.group(2).strip()
        if not pattern.startswith("@"):
            locations.append(
                (modifier, pattern, _location_block(config, match.group()))
            )

    exact = next((item for item in locations if item[:2] == ("=", path)), None)
    prefixes = [
        item
        for item in locations
        if item[0] in (None, "^~") and path.startswith(item[1])
    ]
    prefix = max(prefixes, key=lambda item: len(item[1]), default=None)
    selected = exact or prefix
    if exact is None and (prefix is None or prefix[0] != "^~"):
        selected = next(
            (
                item
                for item in locations
                if item[0] in ("~", "~*")
                and re.search(
                    _nginx_regex_to_python(item[1]),
                    path,
                    re.I if item[0] == "~*" else 0,
                )
            ),
            prefix,
        )
    assert selected is not None, f"No location for {method} {uri}"
    block = selected[2]
    if re.search(r"\breturn\s+404\s*;", block):
        return "blocked"
    proxy = re.search(r"\bproxy_pass\s+(\S+);", block)
    if proxy is None:
        return "static"

    maps = {
        match.group(2): (match.group(1), _location_block(config, match.group()))
        for match in re.finditer(r"(?m)^\s*map\s+(\$\w+)\s+(\$\w+)\s*\{", config)
    }
    variables = {"$request_method": method, "$args": args, "$host": "localhost"}

    def resolve(value: str) -> str:
        if value in variables:
            return variables[value]
        if value not in maps:
            assert not re.fullmatch(r"\$\w+", value), (
                f"Unknown upstream variable {value}"
            )
            return value
        source, map_block = maps[value]
        source_value = resolve(source)
        entries = re.findall(
            r"(?m)^\s*(\S+)\s+(\S+);\s*$",
            map_block[map_block.index("{") + 1 : -1],
        )
        default = next(target for key, target in entries if key == "default")
        for key, target in entries:
            if key != "default" and not key.startswith("~"):
                if key.strip("\"'").lower() == source_value.lower():
                    return resolve(target)
        for key, target in entries:
            if key.startswith("~"):
                expression = key[2:] if key.startswith("~*") else key[1:]
                if re.search(
                    expression, source_value, re.I if key.startswith("~*") else 0
                ):
                    return resolve(target)
        return resolve(default)

    upstream = resolve(proxy.group(1))
    if upstream in {"http://blade_agent_go", "${BLADE_AGENT_SOCKET_UPSTREAM}"}:
        return "go"
    assert upstream in {
        "${BLADE_AGENT_API_UPSTREAM}",
        "${BLADE_AGENT_PYTHON_UPSTREAM}",
        "http://blade_agent_uvicorn",
        "http://host.docker.internal:8021",
        "http://blade_agent_api_backend",
        "http://blade_agent_socket_backend",
    }, f"Unexpected upstream {upstream} for {method} {uri}"
    return "python"


@pytest.mark.parametrize("case", ROUTE_OWNERSHIP_CASES, ids=lambda case: case["name"])
def test_shared_route_ownership_matrix_matches_shipped_nginx(case: dict) -> None:
    runtime = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    for include, path in (
        ("blade-agent-go-routes.conf", RUNTIME_GO_ROUTES),
        ("blade-agent-go-route-maps.conf", RUNTIME_GO_ROUTE_MAPS),
    ):
        directive = f"include /etc/nginx/{include};"
        assert runtime.count(directive) == 1
        runtime = runtime.replace(directive, path.read_text(encoding="utf-8"))
    for name, config, expected in (
        ("runtime", runtime, case["runtime"]),
    ):
        assert _nginx_request_owner(config, case["method"], case["uri"]) == expected, (
            name,
            case["name"],
            case["method"],
            case["uri"],
        )


@pytest.mark.process
@pytest.mark.parametrize("workers", ["1", "2", "4"])
def test_runtime_starts_only_configured_http_workers(
    tmp_path: Path, workers: str
) -> None:
    env, state_dir = _fake_runtime_env(tmp_path)
    env["BLADE_AGENT_PYTHON_WORKERS"] = workers
    count = int(workers)
    base = int(env["BLADE_AGENT_INTERNAL_PORT"])
    expected_ports = {str(base + 2 * i) for i in range(count)}

    script = _signal_script(RUNTIME_ENTRYPOINT, tmp_path / "entrypoint.sh", readiness="")
    process = subprocess.Popen(
        [str(script)], env=env, start_new_session=True
    )
    try:
        ports_file = state_dir / "uvicorn.ports"
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if ports_file.exists():
                seen = {
                    line.strip()
                    for line in ports_file.read_text(encoding="utf-8").splitlines()
                    if line.strip()
                }
                if seen == expected_ports:
                    break
            time.sleep(0.05)
        else:
            seen = set()
            if ports_file.exists():
                seen = {
                    line.strip()
                    for line in ports_file.read_text(encoding="utf-8").splitlines()
                    if line.strip()
                }
            pytest.fail(
                f"workers={workers} started ports {sorted(seen)}, want {sorted(expected_ports)}"
            )
    finally:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(os.getpgid(process.pid), signal.SIGKILL)
        process.wait(timeout=10)


@pytest.mark.process
def test_runtime_restarts_http_worker_and_stops_its_replacement(tmp_path: Path) -> None:
    env, state_dir = _fake_runtime_env(tmp_path)
    env["FAKE_UVICORN_EXIT_STATUS"] = "23"
    env["BLADE_AGENT_PYTHON_WORKERS"] = "1"
    script = _signal_script(RUNTIME_ENTRYPOINT, tmp_path / "entrypoint.sh", readiness="")
    process = subprocess.Popen([str(script)], env=env, start_new_session=True,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        _wait_for_files([state_dir / "uvicorn.failed", state_dir / "uvicorn.pid"], timeout=10)
        assert (state_dir / "uvicorn.failed").read_text() != (state_dir / "uvicorn.pid").read_text()
        assert process.poll() is None, "a restartable worker failure must not stop the service"
        process.send_signal(signal.SIGTERM)
        out, err = process.communicate(timeout=5)
        assert process.returncode == 143, out + err
        assert (state_dir / "uvicorn.term").exists()
        assert (state_dir / "nginx.term").exists()
        assert (state_dir / "ba.term").exists()
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            process.communicate(timeout=5)


def test_runtime_nginx_browser_channel_upgrade() -> None:
    routes = RUNTIME_GO_ROUTES.read_text(encoding="utf-8")
    location = _location_block(routes, "location ~ ^/api/browser/ws/?$ {")
    assert "include /etc/nginx/blade-agent-proxy.conf;" in location
    proxy = RUNTIME_PROXY_CONFIG.read_text(encoding="utf-8")
    assert "proxy_http_version 1.1;" in proxy
    assert "proxy_set_header Upgrade $http_upgrade;" in proxy
    assert "proxy_set_header Connection $connection_upgrade;" in proxy
    assert "proxy_read_timeout 3600s;" in proxy


def test_runtime_nginx_daemon_websocket_and_raw_downloads() -> None:
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    raw = _location_block(template, "location /api/daemon/ {")
    assert "gzip off;" in raw
    assert 'proxy_set_header Accept-Encoding "";' in raw
    assert "location = /ws/daemon" not in template
    routes = RUNTIME_GO_ROUTES.read_text(encoding="utf-8")
    for route in ("^/ws/daemon/?$", "^/api/daemon/instances/[^/]+/cli-sessions/[^/]+/stream/?$"):
        location = _location_block(routes, f"location ~ {route} {{")
        assert "proxy_pass $ba_get;" in location
        assert "include /etc/nginx/blade-agent-proxy.conf;" in location


def test_runtime_nginx_serves_daemon_binaries_without_python() -> None:
    """13MB 的连接程序必须由 nginx 发盘，不能回到 uvicorn。

    走过 FileResponse 时每个下载都在线程池里逐块 read + send，一次 13MB 就占住
    一个 worker 好几秒；用户看到的是 wget / Invoke-WebRequest 慢，而浏览器因为
    多连接和本地缓存反而快。任何一个地方把这条请求转回 proxy_pass，都只会安静地
    退回到那个慢得多的路径，不报错。
    """
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    download = _location_block(
        template, "location ~ ^/api/daemon/download/(?<daemon_platform>"
    )
    assert "alias " in download
    assert "${BLADE_AGENT_DAEMON_DIST_DIR}" in download
    # ^~ 与 regex 的优先级不同，/api/daemon/ 的 gzip off 不会继承下来。
    assert "gzip off;" in download
    assert "proxy_pass" not in download
    # 平台名不等于目录名/文件名：windows 是 blade.exe，x86_64 要归一成 amd64。
    assert "if ($daemon_platform = windows)" in download
    assert "if ($daemon_arch = x86_64)" in download
    assert "$daemon_platform-$daemon_arch/$daemon_binary" in download
    # 下载靠 Content-Disposition 触发，缺了浏览器会直接渲染而不是保存。
    assert "Content-Disposition" in download

    # 未知平台必须自己 404。Python 的下载路由已经删了，落回代理只会变成 502，
    # 而这个地址是 CLI 自升级拼出来的。
    assert "location /api/daemon/download/ { return 404; }" in template


def test_local_nginx_serves_daemon_binaries_from_the_mounted_dist() -> None:
    """本地 dev 没有 entrypoint 的 envsubst，这份 conf 只能写死挂载点。

    start_server.sh 不起 nginx，本地要用 docker/nginx/docker-compose.local.yaml 那份。
    两边路径必须一致：compose 把 dist 挂到 /usr/share/nginx/blade-cli-dist，这里就会
    alias 到那里；改了一边忘了另一边，本地只会得到 404，而生产是好的。
    """
    config = APP_LOCALHOST_NGINX_CONFIG.read_text(encoding="utf-8")
    download = _location_block(
        config, "location ~ ^/api/daemon/download/(?<daemon_platform>"
    )
    assert "alias /usr/share/nginx/blade-cli-dist/" in download
    assert "gzip off;" in download
    assert "if ($daemon_platform = windows)" in download
    assert "if ($daemon_arch = x86_64)" in download
    assert "location /api/daemon/download/ { return 404; }" in config

    compose = (
        REPO_ROOT / "docker" / "nginx" / "docker-compose.local.yaml"
    ).read_text(encoding="utf-8")
    assert "builtin/clis/blade-cli/dist:/usr/share/nginx/blade-cli-dist" in compose


def test_runtime_entrypoint_exports_daemon_dist_dir() -> None:
    entrypoint = RUNTIME_ENTRYPOINT.read_text(encoding="utf-8")
    assert "BLADE_AGENT_DAEMON_DIST_DIR" in entrypoint
    # envsubst 的变量白名单是显式列出的，漏掉就会渲染成空字符串，alias 指向根目录。
    envsubst_line = next(
        line for line in entrypoint.splitlines() if line.startswith("envsubst ")
    )
    assert "${BLADE_AGENT_DAEMON_DIST_DIR}" in envsubst_line


def test_runtime_nginx_drops_retired_phone_routes() -> None:
    """`/api/mobile/hub` 与会话级 `/api/sessions/{id}/phones*` 的路由已不存在。

    进程内的 `_phone_connections` 表随 `remote-adb` 隧道一起下线，这几条钉 worker
    的 location 是死规则（#4439）。留着会让人以为手机状态仍然只活在某个进程里，
    下一代改动就会照着它维护一套不存在的约束。
    """
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    for dead in ("location = /api/mobile/hub", "phones$", "phones/[^/]+/enabled$"):
        assert dead not in template, f"{dead} 对应的路由已删除，location 也应一起删"


def test_runtime_nginx_keeps_token_affinity_for_http_workers() -> None:
    """Keep ordinary requests balanced while preserving token cache locality."""
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    assert re.search(
        r'map \$cookie_blade_token \$blade_agent_worker_hash\s*\{\s*'
        r'""\s+\$request_id;\s*default\s+\$cookie_blade_token;\s*\}',
        template,
    )
    assert "hash $blade_agent_worker_hash consistent;" in template


@pytest.mark.parametrize(
    "route",
    [
        "/api/auth/login",
        "/api/auth/oauth/casdoor/callback",
    ],
)
def test_runtime_nginx_routes_browser_login_to_go(route: str) -> None:
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    routes = (
        RUNTIME_GO_ROUTES.read_text(encoding="utf-8")
        + RUNTIME_GO_ROUTE_MAPS.read_text(encoding="utf-8")
    )
    assert f"location = {route} " not in template
    for method in (("GET", "POST") if route.endswith("/login") else ("GET",)):
        assert _nginx_request_owner(routes, method, route) == "go"


@pytest.mark.parametrize("route", ["/api/auth/extension/authorize", "/api/auth/extension/token"])
def test_runtime_nginx_balances_extension_authorization(route: str) -> None:
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    assert f"location = {route} " not in template
    assert "proxy_pass ${BLADE_AGENT_API_UPSTREAM};" in _location_block(template, "location /api/ {")


def test_runtime_nginx_transfer_ticket_errors_do_not_log_request_targets() -> None:
    routes = RUNTIME_GO_ROUTES.read_text(encoding="utf-8")
    for action in ("chunk", "content", "state", "complete", "failed"):
        location = _location_block(routes, f"location ~ ^/api/daemon/transfers/[^/]+/{action}")
        assert "error_log /dev/null;" in location


def test_runtime_nginx_serves_swagger_assets_from_disk() -> None:
    """Swagger UI 是纯静态文件，生产里不该为它再来一次 uvicorn 往返。

    路径要加引号：`BLADE_AGENT_STATIC_DIR` 是部署方可配的绝对路径，含空格时不加
    引号会被 nginx 解析成多个参数，`nginx -t` 失败、容器起不来。
    """
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    assert 'alias "${BLADE_AGENT_STATIC_DIR}/";' in template
    assert "alias ${BLADE_AGENT_STATIC_DIR}" not in template
    assert "location ^~ /static/ { proxy_pass" not in template


def test_runtime_nginx_security_headers_keep_local_headers_and_backend_logging() -> None:
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    http = template.split("    server {", 1)[0]
    for name in ("X-Blade-Backend", "Server", "X-Powered-By"):
        assert f"proxy_hide_header {name};" in http
    assert "$upstream_http_x_blade_backend" in http
    assert "more_clear_headers" not in http
    assert "server_tokens off;" in http
    assert "ngx_http_headers_more_filter_module" not in template
    for path in ("cicd/Dockerfile", "cicd/Dockerfile.release"):
        assert "libnginx-mod-http-headers-more-filter" not in (REPO_ROOT / path).read_text(encoding="utf-8")

    for header, upstream, default_var, fallback in (
        ("Referrer-Policy", "referrer_policy", "default_referrer_policy", "strict-origin-when-cross-origin"),
        ("X-Content-Type-Options", "x_content_type_options", "default_content_type_options", "nosniff"),
    ):
        assert f"proxy_hide_header {header};" not in http
        block = _location_block(http, f"map $upstream_http_{upstream} ${default_var} {{")
        assert f'"" {fallback};' in block
        assert 'default "";' in block

    for block in [
        http,
        *(
            _location_block(template, marker)
            for marker in (
                "location = / {",
                "location = /index.html {",
                "location /fonts/documents/ {",
                "location /assets/ {",
                "location ^~ /static/ {",
                "location ~ ^/api/daemon/download/(?<daemon_platform>",
                "location / {",
            )
        ),
    ]:
        assert "add_header X-Content-Type-Options $default_content_type_options always;" in block
        assert "add_header Referrer-Policy $default_referrer_policy always;" in block
        assert "add_header X-Request-ID $request_id always;" in block


def test_runtime_nginx_rejects_maps_only_in_platform_static_locations() -> None:
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    for marker in ("location /assets/ {", "location ^~ /static/ {", "location / {"):
        block = _location_block(template, marker)
        assert 'if ($uri ~* "[.]map$") { return 404; }' in block
        assert "add_header Cache-Control" in block
    for marker in ("location ^~ /proxy/ {", "location ^~ /app-proxy/ {"):
        assert "[.]map" not in _location_block(template, marker)
