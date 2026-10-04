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
CLUSTER_NGINX_CONFIG = REPO_ROOT / "cluster_mode" / "nginx" / "ba-nginx.conf"
MESS_NGINX_CONFIG = REPO_ROOT / "mess_mode" / "nginx" / "ba-nginx.conf"
# 真正的 app-localhost.conf 是本机自己改的、已 gitignore；仓库里跟踪的是这份示例，
# 部署照着它抄。断言要盯跟踪的那份，否则本机有没有那个文件会决定测试过不过。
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
CLUSTER_COMPOSE = (
    REPO_ROOT / "cluster_mode" / "examples" / "docker-compose.cluster.yaml"
)
MESS_COMPOSE = REPO_ROOT / "mess_mode" / "examples" / "docker-compose.mess.yaml"
ROUTE_OWNERSHIP_CASES = json.loads(
    (REPO_ROOT / "ba/internal/server/testdata/route_ownership.json").read_text(
        encoding="utf-8"
    )
)


def test_cluster_nginx_proxies_backend_entrypoints() -> None:
    config = CLUSTER_NGINX_CONFIG.read_text(encoding="utf-8")

    for prefix in ("/api/", "/frontend_config/", "/socket.io/"):
        location_start = config.index(f"location ^~ {prefix}")
        location_end = config.index("\n    }\n", location_start)
        location_block = config[location_start:location_end]

        assert "proxy_pass http://host.docker.internal:8021;" in location_block
        assert "proxy_set_header Host $http_host;" in location_block


def test_deployed_nginx_serves_public_config_and_disables_html_cache() -> None:
    for path in (CLUSTER_NGINX_CONFIG, MESS_NGINX_CONFIG):
        config = path.read_text(encoding="utf-8")
        config_start = config.index("location = /config.json")
        config_end = config.index("\n        }", config_start)
        config_block = config[config_start:config_end]
        assert "alias /etc/blade/endpoints.json;" in config_block
        assert "default_type application/json;" in config_block
        assert 'add_header Cache-Control "no-store" always;' in config_block

        index_start = config.index("location = /index.html")
        index_end = config.index("\n        }", index_start)
        index_block = config[index_start:index_end]
        assert 'add_header Cache-Control "no-store" always;' in index_block
        assert "try_files /index.html =404;" in index_block

        assets_start = config.index("location ^~ /assets/")
        assets_end = config.index("\n        }", assets_start)
        assets_block = config[assets_start:assets_end]
        assert (
            'add_header Cache-Control "public, max-age=31536000, immutable" always;'
            in assets_block
        )


def test_deployed_nginx_preserves_engineio_transport_and_streaming() -> None:
    for path in (CLUSTER_NGINX_CONFIG, MESS_NGINX_CONFIG):
        config = path.read_text(encoding="utf-8")
        assert "map $http_upgrade $connection_upgrade {" in config
        assert '        "" close;' in config

        location_start = config.index("location ^~ /socket.io/")
        location_end = config.index("\n        }", location_start)
        location_block = config[location_start:location_end]
        assert "proxy_set_header Upgrade $http_upgrade;" in location_block
        assert "proxy_set_header Connection $connection_upgrade;" in location_block
        assert "proxy_request_buffering off;" in location_block
        assert "proxy_buffering off;" in location_block


def test_runtime_nginx_offloads_static_files_and_proxies_all_dynamic_channels() -> None:
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    proxy = RUNTIME_PROXY_CONFIG.read_text(encoding="utf-8")

    assert "listen ${BLADE_AGENT_PORT};" in template
    assert "server 127.0.0.1:${BLADE_AGENT_INTERNAL_PORT};" in template
    assert 'root "${FRONTEND_DIST_DIR}";' in template
    assert "try_files $uri @blade_agent_spa;" in template
    assert 'add_header Cache-Control "no-store" always;' in template
    assert 'add_header Cache-Control "public, max-age=31536000, immutable";' in template
    assert "client_max_body_size 0;" in template
    assert "default upgrade;" in template
    assert "'' '';" in template
    assert "geo $blade_agent_trusted_outer_proxy" in template
    assert "127.0.0.1/32 1;" in template
    # 线上外层网关(39 → 220 走 virbr0 192.168.122.1)不在 loopback,也要被信任,
    # 否则 X-Forwarded-Proto 被丢弃、登录 redirect_uri 退化成 http,纯 TLS 端口上的
    # 已发布应用域(bladeai.site:8443)回调直接失败。公网地址仍不信任。
    for cidr in ("10.0.0.0/8 1;", "172.16.0.0/12 1;", "192.168.0.0/16 1;"):
        assert cidr in template
    assert "default 0;" in template
    assert "::1/128 1;" in template
    assert "~^1:(https|http)$ $1;" in template

    for prefix in (
        "/frontend_config/",
        "/socket.io/",
        "/proxy/",
        "/app-proxy/",
        "/ws/",
        "/static/",
    ):
        # ^~ is load-bearing: nginx prefers a regex location over a plain
        # prefix one, so without it the SPA location below would take /api/ and
        # answer every JSON endpoint with the app shell.
        assert f"location ^~ {prefix}" in template

    # /api/ is the exception: `ba routes --nginx` writes one regex location per
    # migrated route into the include above, and `^~` outranks every regex. A
    # `^~ /api/` therefore sends each migrated path back to Python, silently.
    assert "location ^~ /api/ {" not in template
    assert "location /api/ {" in template
    assert "include /etc/nginx/blade-agent-go-routes.conf;" in template

    # The daemon install script and download are consumed as raw bytes. This
    # narrow ^~ exception must never swallow a route migrated to Go.
    daemon = _location_block(template, "location ^~ /api/daemon/ {")
    assert "gzip off;" in daemon
    assert 'proxy_set_header Accept-Encoding "";' in daemon
    assert "proxy_pass ${BLADE_AGENT_API_UPSTREAM};" in daemon
    assert "/api/daemon" not in RUNTIME_GO_ROUTES.read_text(encoding="utf-8")

    assert "proxy_set_header Host $http_host;" in proxy
    assert "proxy_set_header X-Forwarded-Proto $blade_agent_forwarded_proto;" in proxy
    assert "proxy_set_header Upgrade $http_upgrade;" in proxy
    assert "proxy_set_header Connection $connection_upgrade;" in proxy
    assert "proxy_request_buffering off;" in proxy
    assert "proxy_buffering off;" in proxy
    assert "proxy_read_timeout 3600s;" in proxy


def test_runtime_nginx_checks_files_before_the_spa_gateway() -> None:
    """Real files stay on disk; only file-less paths reach Go's app shell.

    The SPA fallback must not be a regex location. nginx prefers a regex
    location over a plain prefix location for every path it matches, so a regex
    fallback answers /images/*, /fonts/* and /tailwindcss.js with index.html
    while still returning 200: the files are on disk, nothing errors, and the
    page quietly loses its brand assets. That failure only shows up on a running
    deployment, so the location shape is pinned here.
    """
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")

    # The file check runs first, and only its miss reaches the fallback.
    assert "try_files $uri @blade_agent_spa;" in _location_block(
        template, "location / {"
    )
    assert "proxy_pass ${BLADE_AGENT_SPA_UPSTREAM};" in _location_block(
        template, "location @blade_agent_spa {"
    )
    # The upstream is referenced exactly once, from that named location; a
    # second reference is how a regex location would take the assets back.
    assert template.count("${BLADE_AGENT_SPA_UPSTREAM}") == 1

    # No regex location may own the fallback: any regex location it lives in
    # outranks `location /` above and turns every static asset into the shell.
    for line in template.splitlines():
        opener = line.strip()
        if opener.startswith("location ~"):
            assert "${BLADE_AGENT_SPA_UPSTREAM}" not in _location_block(
                template, opener
            ), opener

    # Dynamic prefixes own their paths whatever a future build contains.
    for prefix in (
        "/frontend_config/",
        "/static/",
        "/socket.io/",
        "/docs/",
    ):
        assert f"location ^~ {prefix} {{" in template

    # Assets and the root document keep nginx as their owner, so a static
    # request never enters any backend's request loop.
    assert template.count("try_files $uri =404;") >= 1

    entrypoint = RUNTIME_ENTRYPOINT.read_text(encoding="utf-8")
    assert 'readonly spa_upstream="http://blade_agent_go"' in entrypoint
    assert "${BLADE_AGENT_SPA_UPSTREAM}" in entrypoint


def test_runtime_nginx_lets_go_route_regexes_own_api() -> None:
    """`/api/` must stay a plain prefix, or the Go cutover stops working.

    `ba routes --nginx` emits one regex location per migrated route into the
    include before `location /api/`. nginx ranks a `^~` prefix above *every*
    regex, so a `^~ /api/` sends all of them back to Python at once: paths
    Python still serves look healthy, paths it dropped answer 404, and nothing
    in the logs says which backend should have answered.

    Dropping the modifier makes the prefix outranked by regexes instead, so the
    same defect reappears the moment an unrelated regex claims /api/*. That is
    what this test pins: no regex location in the template may match an /api/
    path.
    """
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")

    server = _location_block(template, "    server {")
    assert "location /api/ {" in server

    # Every regex location the template declares, matched the way nginx does.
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

    # A `^~` on /api/ is the other half of the same defect.
    assert "location ^~ /api/ {" not in template
    # The internal bridge stays explicitly blocked, and stays a `^~` so that no
    # future regex can expose it.
    assert "location ^~ /api/internal/ { return 404; }" in template


def test_metrics_scrape_reaches_the_go_gateway() -> None:
    """`/metrics` 必须落到 Go 网关，否则 Go 的指标一个都采不到。

    Prometheus 抓的是网关地址。网关只回答 `ba routes` 里列出的路径，而
    `/metrics` 不在那份清单里时，请求会沿着 nginx 的 `location /` 兜底打到
    Python——暴露出来的只有 Python 那一半，Go 网关自己的计数永远采不到。

    这条不会报错：HTTP 200、响应是一份合法的 exposition、Prometheus 显示
    target 健康，只是少了一半指标。所以路由在这里钉住。
    """
    routes = RUNTIME_GO_ROUTES.read_text(encoding="utf-8")
    assert re.search(r"^location ~ \^/metrics/\?\$ \{", routes, re.MULTILINE), (
        "/metrics 不在 Go 路由表里，抓取会落到 Python，Go 指标全部丢失"
    )


def test_go_route_map_fallback_follows_the_worker_count() -> None:
    """Go 生成的 map 兜底不能写死单 worker upstream。

    Go 的 regex location 优先于 `/api/` 前缀（见上一个用例），所以凡是命中
    regex 但方法不归 Go 的请求，去向由 map 的 `default` 决定，而不是
    `${BLADE_AGENT_API_UPSTREAM}`。`POST /api/sessions` 就在其中，会话归属绑的
    是收到请求的那个进程——兜底写死单 worker，多 worker 部署下所有新会话的
    owner 就恒定是主 worker，其余 worker 只做转发（#2756）。

    nginx 不会为此报错：配置合法、请求有人应答，只是 8 个进程里 7 个闲着。
    """
    maps = RUNTIME_GO_ROUTE_MAPS.read_text(encoding="utf-8")
    defaults = [
        line.strip()
        for line in maps.splitlines()
        if line.strip().startswith("default ")
    ]
    assert defaults, "生成的 map 不再有 default 分支，断言需要重写"
    assert set(defaults) == {"default $blade_agent_python_upstream;"}
    assert "blade_agent_uvicorn" not in maps

    # 变量必须在 include 之前定义好。nginx 的 map 之间不讲顺序，但把定义放在
    # include 后面会让"谁定义了它"变得难找。
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    definition = "map $host $blade_agent_python_upstream {"
    include = "include /etc/nginx/blade-agent-go-route-maps.conf;"
    assert definition in template
    assert template.index(definition) < template.index(include)
    assert "${BLADE_AGENT_PYTHON_UPSTREAM}" in _location_block(template, definition)

    # 兜底与 /api/ 必须同一个 upstream,否则同一用户的普通请求和兜底请求会落到
    # 不同 worker,会话状态跟着分裂。
    entrypoint = RUNTIME_ENTRYPOINT.read_text(encoding="utf-8")
    branches = re.findall(
        r'export BLADE_AGENT_API_UPSTREAM="([^"]+)"\n'
        r"(?:.*\n)*?"
        r'\s*export BLADE_AGENT_PYTHON_UPSTREAM="([^"]+)"',
        entrypoint,
    )
    assert len(branches) == 2, "单/多 worker 两个分支都要给 PYTHON_UPSTREAM 赋值"
    for api_upstream, python_upstream in branches:
        assert api_upstream == python_upstream
    # 不在 envsubst 白名单里的变量会原样留在配置里,nginx 报 unknown variable。
    envsubst = next(
        line for line in entrypoint.splitlines() if line.strip().startswith("envsubst ")
    )
    assert "${BLADE_AGENT_PYTHON_UPSTREAM}" in envsubst


def test_app_localhost_nginx_defines_the_go_map_fallback_variable() -> None:
    """本地 dev 的示例配置 include 同一份生成 map,也得定义那个变量。

    生成文件是两边共用的,运行时镜像靠 envsubst 注入,这份示例不过 envsubst,
    所以必须自己写一份定义。缺了它 nginx 直接起不来（unknown variable）。
    """
    config = APP_LOCALHOST_NGINX_CONFIG.read_text(encoding="utf-8")
    assert "include /etc/nginx/blade-agent-go-route-maps.conf;" in config
    definition = "map $host $blade_agent_python_upstream {"
    assert definition in config
    assert "http://blade_agent_uvicorn;" in _location_block(config, definition)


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
    # 单容器多 uvicorn 由 entrypoint 监督：只处理进程退出，带退避重启，
    # 超过上限整体退出让容器重启策略接手。
    assert "max_worker_restarts=" in entrypoint
    assert "http_worker_pids[exited_index]=" in entrypoint
    assert "--host 127.0.0.1" in entrypoint

    healthcheck = RUNTIME_HEALTHCHECK.read_text(encoding="utf-8")
    assert "BLADE_AGENT_HEALTHCHECK_URL" in healthcheck
    assert "http://127.0.0.1:$public_port/api/health" in healthcheck
    assert "urls=(" not in healthcheck

    cluster_compose = CLUSTER_COMPOSE.read_text(encoding="utf-8")
    assert (
        "BLADE_AGENT_HEALTHCHECK_URL: http://127.0.0.1:8021/health" in cluster_compose
    )
    assert (
        "BLADE_AGENT_HEALTHCHECK_URL: http://127.0.0.1:80/api/health" in cluster_compose
    )
    mess_compose = MESS_COMPOSE.read_text(encoding="utf-8")
    assert "BLADE_AGENT_HEALTHCHECK_URL: http://127.0.0.1:80/api/health" in mess_compose


def test_direct_python_workers_keep_history_and_extra_info_fallback() -> None:
    """Direct worker topologies retain Python-only routes behind Go cutovers."""
    compose = CLUSTER_COMPOSE.read_text(encoding="utf-8")
    mess_compose = MESS_COMPOSE.read_text(encoding="utf-8")
    route_source = (
        REPO_ROOT
        / "server"
        / "src"
        / "blade_agent"
        / "server"
        / "routes"
        / "session_extra_info.py"
    ).read_text(encoding="utf-8")
    app_source = (
        REPO_ROOT / "server" / "src" / "blade_agent" / "server" / "app.py"
    ).read_text(encoding="utf-8")
    sessions_source = (
        REPO_ROOT
        / "server"
        / "src"
        / "blade_agent"
        / "server"
        / "routes"
        / "sessions.py"
    ).read_text(encoding="utf-8")

    assert 'command: ["uvicorn", "blade_agent.server.app:create_app"' in compose
    assert 'command: ["uvicorn", "blade_agent.server.app:create_app"' in mess_compose
    assert "session_extra_info" in route_source
    assert "session_extra_info," in app_source
    assert "app.include_router(session_extra_info.router)" in app_source
    for path in (
        "/{session_id}/messages",
        "/{session_id}/turns",
        "/{session_id}/history",
        # 消息导航目录只有 Python 一份实现（Go 侧没有对应 handler），直连 uvicorn 的
        # 部署必须自己注册它。
        "/{session_id}/turn-index",
    ):
        assert f'@router.get("{path}"' in sessions_source


def test_runtime_gateway_serves_history_locate_in_go() -> None:
    """带 from_entry_id 的定位请求归 Go，不再按查询串分流给 Python。

    切片与校验已经搬进 Go handler，所以 nginx 不需要再为 /turns 生成查询串 map。
    这条用例钉的是"别把它又推回 Python"——那种回退不会报错，只会让定位重新走
    一遗 Python 的全量投影。
    """
    locations = RUNTIME_GO_ROUTES.read_text(encoding="utf-8")
    maps = RUNTIME_GO_ROUTE_MAPS.read_text(encoding="utf-8")

    turns_location = re.search(
        r"location ~ \^/api/sessions/\[\^/\]\+/turns/\?\$ \{(.*?)\n\}",
        locations,
        re.S,
    )
    assert turns_location is not None, "turns 的 location 不在 Go 路由表里"
    # 与方法名共用同一个变量：default 分支的用途只剩"方法不匹配时回落 Python"。
    assert "proxy_pass $ba_get;" in turns_location.group(1)

    # /turns 的查询串 map 已经删干净；残留的 $ba_sessions_turns 说明定位又被推回
    # 了 Python。
    assert "$ba_sessions_turns" not in locations
    assert "$ba_sessions_turns" not in maps
    assert "from_entry_id" not in maps

    # 目录接口仍没有 Go 实现，整条走 nginx 的 /api/ 前缀；一旦被 Go 路由表认领，请求
    # 会以 Go 自己的 JSON 404 结束，Python 那份实现收不到。
    assert "/turn-index" not in locations


def _write_executable(path: Path, content: str) -> None:
    path.write_text(content, encoding="utf-8")
    path.chmod(0o755)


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

    _write_executable(
        bin_dir / "envsubst",
        """#!/usr/bin/env bash
sed -e "s/\\${BLADE_AGENT_PORT}/${BLADE_AGENT_PORT}/g" \\
    -e "s/\\${BLADE_AGENT_INTERNAL_PORT}/${BLADE_AGENT_INTERNAL_PORT}/g" \\
    -e "s|\\${FRONTEND_DIST_DIR}|${FRONTEND_DIST_DIR}|g"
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
if [[ -n "${FAKE_UVICORN_EXIT_STATUS:-}" ]]; then
    echo ready >"$FAKE_STATE/uvicorn.ready"
    for _ in {1..100}; do
        [[ -f "$FAKE_STATE/nginx.ready" ]] && break
        sleep 0.01
    done
    exit "$FAKE_UVICORN_EXIT_STATUS"
fi
trap 'echo term >"$FAKE_STATE/uvicorn.term"; exit 0' TERM INT QUIT
for ((i = 1; i <= $#; i++)); do
    if [[ "${!i}" == "--port" ]]; then
        j=$((i + 1))
        echo "${!j}" >>"$FAKE_STATE/uvicorn.ports"
    fi
done
echo ready >"$FAKE_STATE/uvicorn.ready"
while :; do sleep 0.05; done
""",
    )
    _write_executable(
        bin_dir / "ba",
        """#!/usr/bin/env bash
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
            # daemon worker 在 internal_port - 1，所以 internal 不能紧挨 public，
            # 否则 daemon 端口会撞上对外端口、被 entrypoint 的守卫拦下。
            "BLADE_AGENT_INTERNAL_PORT": "18090",
            "FRONTEND_DIST_DIR": str(frontend_dist),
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
    # Keep the test offline: the local Redis container is faked as ready.
    _write_executable(
        bin_dir / "docker", '#!/usr/bin/env bash\n[ "$1" = exec ] && echo PONG\nexit 0\n'
    )
    wrapper = """#!/usr/bin/env bash
name=$(basename "$0")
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
    process = subprocess.Popen(
        [str(START_SERVER)],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        _wait_for_files([state_dir / "uv.child.ready", state_dir / "go.child.ready"])
        process.send_signal(shutdown_signal)
        process.communicate(timeout=5)
        _wait_for_files([state_dir / "uv.child.term", state_dir / "go.child.term"])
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
        # daemon = internal-1 = public：紧挨着配就会撞。
        ("18081", "collides with BLADE_AGENT_PORT"),
        # daemon = internal-1 = 18021，Go 的端口。
        ("18022", "collides with Go port 18021"),
        # daemon 掉到 1024 以下。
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
        ("FAKE_UVICORN_EXIT_STATUS", 23, "nginx"),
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

    completed = subprocess.run(
        [str(RUNTIME_ENTRYPOINT)],
        env=env,
        text=True,
        capture_output=True,
        timeout=5,
        check=False,
    )

    assert completed.returncode == exit_status
    assert (state_dir / f"{terminated_process}.term").is_file()


@pytest.mark.process
def test_runtime_entrypoint_forwards_term_to_both_children(tmp_path: Path) -> None:
    env, state_dir = _fake_runtime_env(tmp_path)
    process = subprocess.Popen(
        [str(RUNTIME_ENTRYPOINT)],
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


def test_app_localhost_nginx_routes_preview_hosts_to_session_proxy() -> None:
    config = APP_LOCALHOST_NGINX_CONFIG.read_text(encoding="utf-8")

    sandbox_server_name = (
        r"server_name ~^(?<app_port>[0-9]+)-(?<session_id>.+)-test\.app\.ba\.test$;"
    )
    assert sandbox_server_name in config
    assert (
        "proxy_pass http://blade_agent_uvicorn/proxy/$session_id/$app_port$request_uri;"
        in config
    )
    assert "server host.docker.internal:8020;" in config
    assert "proxy_set_header Upgrade $http_upgrade;" in config


def test_app_localhost_nginx_routes_published_apps_to_app_proxy() -> None:
    config = APP_LOCALHOST_NGINX_CONFIG.read_text(encoding="utf-8")

    published_server_name = r"server_name ~^(?<app_label>.+)\.app\.ba\.test$;"
    assert published_server_name in config
    assert (
        "proxy_pass http://blade_agent_uvicorn/app-proxy/$app_label$request_uri;"
        in config
    )

    # 沙盒那条(带 -test 的更具体正则)必须排在通配 published 之前,否则会被抢先命中
    sandbox_idx = config.index(r"-test\.app\.ba\.test$")
    published_idx = config.index(r"server_name ~^(?<app_label>.+)\.app\.ba\.test$;")
    assert sandbox_idx < published_idx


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
    if upstream == "http://blade_agent_go":
        return "go"
    assert upstream in {
        "${BLADE_AGENT_API_UPSTREAM}",
        "${BLADE_AGENT_PYTHON_UPSTREAM}",
        "${BLADE_AGENT_SOCKET_UPSTREAM}",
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
        ("cluster", CLUSTER_NGINX_CONFIG.read_text(encoding="utf-8"), case["legacy"]),
        ("mess", MESS_NGINX_CONFIG.read_text(encoding="utf-8"), case["legacy"]),
    ):
        assert _nginx_request_owner(config, case["method"], case["uri"]) == expected, (
            name,
            case["name"],
            case["method"],
            case["uri"],
        )


def test_app_localhost_nginx_keeps_app_auth_on_app_host() -> None:
    config = APP_LOCALHOST_NGINX_CONFIG.read_text(encoding="utf-8")

    sandbox_idx = config.index(
        r"server_name ~^(?<app_port>[0-9]+)-(?<session_id>.+)-test\.app\.ba\.test$;"
    )
    published_idx = config.index(r"server_name ~^(?<app_label>.+)\.app\.ba\.test$;")
    sandbox_block = config[sandbox_idx:published_idx]
    published_block = config[published_idx:]

    # 不带 next 的登录页回落到应用代理:目标必须跟该 server 的 location / 完全一致,
    # 沙盒走 /proxy/<session>/<port>,已发布应用走 /app-proxy/<label>。
    expected_fallback = {
        id(
            sandbox_block
        ): "rewrite ^ /proxy/$session_id/$app_port/api/auth/login break;",
        id(published_block): "rewrite ^ /app-proxy/$app_label/api/auth/login break;",
    }
    expected_proxy = {
        id(sandbox_block): (
            "proxy_pass http://blade_agent_uvicorn/proxy/$session_id/$app_port$request_uri;"
        ),
        id(published_block): (
            "proxy_pass http://blade_agent_uvicorn/app-proxy/$app_label$request_uri;"
        ),
    }
    for block in (sandbox_block, published_block):
        # 带 next 的登录请求和 Casdoor 回调直达 BA 真路由(proxy_pass 不带 URI)。
        # 断言落在各自的 location 块内部:整个 server 块里找的话,回调块的指令会
        # 替登录块"顶数",登录块被改成转发给应用也发现不了。
        login = _location_block(block, "location = /api/auth/login {")
        assert "proxy_pass http://blade_agent_uvicorn;" in login
        assert "proxy_set_header Host $http_host;" in login
        # 没有平台标记的 /api/auth/login 是应用自己的登录页,要回到应用代理
        assert 'if ($arg_blade_login != "1") { return 418; }' in login
        assert "error_page 418 = @app_proxy_login;" in login

        callback = _location_block(
            block, "location = /api/auth/oauth/casdoor/callback {"
        )
        assert "proxy_pass http://blade_agent_uvicorn;" in callback
        assert "proxy_set_header Host $http_host;" in callback

        logout = _location_block(block, "location = /api/auth/logout {")
        assert "proxy_pass http://blade_agent_uvicorn;" in logout
        assert "proxy_set_header Host $http_host;" in logout

        fallback = _location_block(block, "location @app_proxy_login {")
        assert expected_fallback[id(block)] in fallback
        assert "proxy_pass http://blade_agent_uvicorn;" in fallback
        assert expected_proxy[id(block)] in _location_block(block, "location / {")


def test_app_localhost_nginx_carves_out_sdk_auth_to_backend() -> None:
    """子域自己的 Casdoor 登录:只有带 next 的 /api/auth/login 和 Casdoor 回调直接转
    BA 真路由(两个 server 各一套),不进 /proxy、/app-proxy,好让 BA 按子域 Host 拼
    redirect_uri、种该子域 cookie;其余 /api/auth/* 仍然属于应用自己,回到应用代理。"""
    config = APP_LOCALHOST_NGINX_CONFIG.read_text(encoding="utf-8")
    assert config.count("location = /api/auth/login {") == 2
    assert config.count("location = /api/auth/oauth/casdoor/callback {") == 2
    assert config.count("location = /api/auth/logout {") == 2
    assert config.count("location @app_proxy_login {") == 2
    # 整个 /api/auth/ 前缀不再整体劫持,不带 next 的登录页要留给应用
    assert "location ^~ /api/auth/ {" not in config
    # 认证路径整体透传给 BA(proxy_pass 不带 URI,原样带上 /api/auth/...)
    assert "proxy_pass http://blade_agent_uvicorn;" in config


@pytest.mark.process
@pytest.mark.parametrize("workers", ["1", "2", "4"])
def test_daemon_worker_only_exists_for_multiple_workers(
    tmp_path: Path, workers: str
) -> None:
    # 单 worker 必须还是一个进程。daemon worker 一旦拆出去，DaemonRegistry 的
    # 每一处进程内读取都会跨进程——终端订阅、在线判定、密钥吊销都在那条路径
    # 上。所以"不设 BLADE_AGENT_PYTHON_WORKERS 的部署行为不变"这句话，靠的就
    # 是这里不多起那个进程。
    env, state_dir = _fake_runtime_env(tmp_path)
    env["BLADE_AGENT_PYTHON_WORKERS"] = workers
    count = int(workers)
    base = int(env["BLADE_AGENT_INTERNAL_PORT"])
    expected_ports = {str(base + 2 * i) for i in range(count)}
    if count > 1:
        # daemon worker 在业务阶梯**下方**，不在它之后——排在之后会被缩容
        # 撞上旧业务端口（#2789）。
        expected_ports.add(str(base - 1))

    # 自己一个进程组：收尾时整组一起杀，不依赖 entrypoint 的信号转发——
    # 本用例断言的是启动拓扑，不该被关闭语义的平台差异带偏。
    process = subprocess.Popen(
        [str(RUNTIME_ENTRYPOINT)], env=env, start_new_session=True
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


BROWSER_CHANNEL_LOCATIONS = (
    "/api/browser/ws",
    "/api/browser/command",
    "/api/browser/status",
)


@pytest.mark.parametrize("path", BROWSER_CHANNEL_LOCATIONS)
def test_runtime_nginx_pins_the_browser_channel_to_one_worker(path: str) -> None:
    """插件连接表是进程内状态，三个入口必须落在同一个 worker 上。

    插件的 WebSocket 与沙盒里 blade browser 发来的命令都不带 blade_token，
    hash key 落到 $remote_addr——一个是用户浏览器公网 IP，一个是沙盒容器 IP，
    多 worker 下几乎必然分到不同进程，命令那侧查不到连接，恒报「插件未连接」
    （#2958）。少钉一个入口就等于没修。
    """
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    marker = f"location = {path} "
    assert marker in template, f"{path} 必须是精确匹配 location，否则会被 /api/ 前缀接走"
    location = template.split(marker, 1)[1].split("\n        }", 1)[0]
    # 和 /ws/daemon 同一个理由：单 worker 时必须能指回业务进程，不能写死。
    assert "${BLADE_AGENT_DAEMON_UPSTREAM}" in location
    assert "blade_agent_daemon_worker" not in location
    assert "blade-agent-proxy.conf" in location, "WebSocket 升级头来自这个 include"


def test_browser_channel_and_daemon_ws_share_one_upstream() -> None:
    """三个插件入口与 /ws/daemon 必须解析到同一个 upstream 变量。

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


def test_extension_download_stays_on_the_hashed_pool() -> None:
    """extension.zip 是静态下载，不碰连接表，不该跟着挤到单个 worker。"""
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    assert "location = /api/browser/extension.zip" not in template


def test_runtime_nginx_routes_ws_daemon_through_a_substituted_upstream() -> None:
    # 单 worker 时 /ws/daemon 必须能指回业务进程，所以这里不能写死
    # blade_agent_daemon_worker——写死就等于强制拆进程。
    template = RUNTIME_NGINX_TEMPLATE.read_text(encoding="utf-8")
    location = template.split("location = /ws/daemon", 1)[1].split("\n        }", 1)[0]
    assert "${BLADE_AGENT_DAEMON_UPSTREAM}" in location
    assert "blade_agent_daemon_worker" not in location


@pytest.mark.parametrize(
    ("path", "upstream"),
    [
        (r"^/api/chat-groups/[^/]+/assets/?$", "$ba_get"),
        (r"^/api/chat-groups/[^/]+/assets/file/?$", "$ba_delete_get"),
        (r"^/api/chat-groups/[^/]+/assets/upload/?$", "$ba_post"),
        (r"^/api/chat-groups/[^/]+/assets/folders/?$", "$ba_post"),
        (r"^/api/topic-agent/files/?$", "$ba_get_post"),
        (r"^/api/topic-agent/files/content/?$", "$ba_get"),
        (r"^/api/topic-agent/files/submit/?$", "$ba_post"),
    ],
)
def test_topic_asset_routes_reach_go_in_shipped_nginx(path: str, upstream: str) -> None:
    # Direct Go handler tests do not cover the deployed Python fallback router.
    routes = RUNTIME_GO_ROUTES.read_text(encoding="utf-8")
    block = _location_block(routes, f"location ~ {path}")
    assert f"proxy_pass {upstream};" in block
    assert "include /etc/nginx/blade-agent-proxy.conf;" in block
    maps = RUNTIME_GO_ROUTE_MAPS.read_text(encoding="utf-8")
    assert f"map $request_method {upstream} {{" in maps
