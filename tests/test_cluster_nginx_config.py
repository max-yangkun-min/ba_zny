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
        pattern = re.compile(expression)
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
@pytest.mark.parametrize(
    ("internal_port", "expected_message"),
    [
        ("18081", "collides with BLADE_AGENT_PORT"),
        ("18022", "collides with Go port 18021"),
        ("1024", "below 1024"),
    ],
)
def test_runtime_entrypoint_rejects_colliding_daemon_worker_port(
    tmp_path: Path, internal_port: str, expected_message: str
) -> None:
    """daemon worker 在内部端口下方，撞号必须在启动期响一声。

    它不在 validate_port 的保护范围里：那个函数只看 BLADE_AGENT_PORT 和
    BLADE_AGENT_INTERNAL_PORT 本身。没有这几条守卫的话，配错的后果是 nginx
    把 daemon 连接转给别人，而不是启动失败——又是一条只会安静不工作的路径。
    """
    env, _ = _fake_runtime_env(tmp_path)
    env["BLADE_AGENT_INTERNAL_PORT"] = internal_port
    env["BLADE_AGENT_PYTHON_WORKERS"] = "2"

    completed = subprocess.run(
        [str(RUNTIME_ENTRYPOINT)], env=env, text=True, capture_output=True, timeout=5
    )

    assert completed.returncode == 64
    assert expected_message in completed.stderr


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
                and re.search(item[1], path, re.I if item[0] == "~*" else 0)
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
def test_daemon_worker_only_exists_for_multiple_workers(
    tmp_path: Path, workers: str
) -> None:
    env, state_dir = _fake_runtime_env(tmp_path)
    env["BLADE_AGENT_PYTHON_WORKERS"] = workers
    count = int(workers)
    base = int(env["BLADE_AGENT_INTERNAL_PORT"])
    expected_ports = {str(base + 2 * i) for i in range(count)}
    if count > 1:
        expected_ports.add(str(base - 1))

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


BROWSER_CHANNEL_LOCATIONS = (
    "/api/browser/ws",
    "/api/browser/command",
    "/api/browser/status",
    "/api/browser/clients",
)


@pytest.mark.parametrize("path", BROWSER_CHANNEL_LOCATIONS)
def test_runtime_nginx_pins_the_browser_channel_to_one_worker(path: str) -> None:
    """插件连接表是进程内状态，所有入口必须落在同一个 worker 上。

    插件的 WebSocket 与沙盒里 blade browser 发来的命令都不带 blade_token，
    hash key 落到 $remote_addr——一个是用户浏览器公网 IP，一个是沙盒容器 IP，
    多 worker 下几乎必然分到不同进程，命令那侧查不到连接，恒报「插件未连接」
    （#2958）。少钉一个入口就等于没修。
    """
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    marker = f"location = {path} "
    assert marker in template, f"{path} 必须是精确匹配 location，否则会被 /api/ 前缀接走"
    location = template.split(marker, 1)[1].split("\n        }", 1)[0]
    assert "${BLADE_AGENT_DAEMON_UPSTREAM}" in location
    assert "blade_agent_daemon_worker" not in location
    assert "blade-agent-proxy.conf" in location, "WebSocket 升级头来自这个 include"


def test_browser_channel_and_daemon_ws_share_one_upstream() -> None:
    """插件入口与 /ws/daemon 必须解析到同一个 upstream 变量。

    分别钉到不同 worker 等于没钉：连接表还是跨不过进程。
    """
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    upstreams = set()
    for path in ("/ws/daemon", *BROWSER_CHANNEL_LOCATIONS):
        location = template.split(f"location = {path} ", 1)[1].split("\n        }", 1)[0]
        upstreams.update(
            line.split("proxy_pass", 1)[1].strip().rstrip(";")
            for line in location.splitlines()
            if "proxy_pass" in line
        )
    assert upstreams == {"${BLADE_AGENT_DAEMON_UPSTREAM}"}, upstreams


def test_runtime_nginx_pins_the_phone_device_list_to_the_daemon_worker() -> None:
    """手机在线状态来自进程内的 DaemonRegistry，不是数据库。

    `list_devices()` 用 `online_ids_async()` 查本进程的连接表；手机连接钉在
    daemon worker 上，这条列表就必须跟它落在同一个进程，否则每台连着的手机都
    会被报成离线——不报错，只是状态错。
    """
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    marker = "location = /api/phone/devices "
    assert marker in template, "/api/phone/devices 必须是精确匹配，否则会被 /api/ 前缀接走"
    location = template.split(marker, 1)[1].split("\n        }", 1)[0]
    assert "${BLADE_AGENT_DAEMON_UPSTREAM}" in location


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
def test_runtime_nginx_keeps_auth_state_on_one_worker(route: str) -> None:
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    location = _location_block(template, f"location = {route} {{")
    assert "proxy_pass http://blade_agent_uvicorn;" in location
    upstream = _location_block(template, "upstream blade_agent_uvicorn {")
    assert re.findall(r"\bserver\s+(\S+);", upstream) == [
        "127.0.0.1:${BLADE_AGENT_INTERNAL_PORT}"
    ]


@pytest.mark.parametrize("route", ["/api/auth/extension/authorize", "/api/auth/extension/token"])
def test_runtime_nginx_balances_extension_authorization(route: str) -> None:
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    assert f"location = {route} " not in template
    assert "proxy_pass ${BLADE_AGENT_API_UPSTREAM};" in _location_block(template, "location /api/ {")


def test_runtime_nginx_keeps_both_transfer_clients_on_the_daemon_worker() -> None:
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    session = _location_block(template, "location ~ ^/api/sessions/[^/]+/computers/")
    daemon = _location_block(template, "location ^~ /api/daemon/transfers/ {")
    for location in (session, daemon):
        assert "proxy_pass ${BLADE_AGENT_DAEMON_UPSTREAM};" in location
    pattern = session.splitlines()[0].removeprefix("location ~ ").removesuffix(" {")
    base = "/api/sessions/session/computers/desktop/"
    for tail in ("transfers", "transfers/tr_test", "transfers/tr_test/chunk"):
        assert re.search(pattern, base + tail)
    assert not re.search(pattern, base + "transfers-other")


def test_runtime_nginx_serves_swagger_assets_from_disk() -> None:
    """Swagger UI 是纯静态文件，生产里不该为它再来一次 uvicorn 往返。

    路径要加引号：`BLADE_AGENT_STATIC_DIR` 是部署方可配的绝对路径，含空格时不加
    引号会被 nginx 解析成多个参数，`nginx -t` 失败、容器起不来。
    """
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    assert 'alias "${BLADE_AGENT_STATIC_DIR}/";' in template
    assert "alias ${BLADE_AGENT_STATIC_DIR}" not in template
    assert "location ^~ /static/ { proxy_pass" not in template
