from __future__ import annotations

import os
from pathlib import Path
import signal
import subprocess
import time

import pytest


REPO_ROOT = Path(__file__).resolve().parents[1]
CLUSTER_NGINX_CONFIG = REPO_ROOT / "cluster_mode" / "nginx" / "ba-nginx.conf"
MESS_NGINX_CONFIG = REPO_ROOT / "mess_mode" / "nginx" / "ba-nginx.conf"
APP_LOCALHOST_NGINX_CONFIG = REPO_ROOT / "docker" / "nginx" / "app-localhost.conf"
RUNTIME_NGINX_TEMPLATE = REPO_ROOT / "docker" / "runtime" / "nginx.conf.template"
RUNTIME_PROXY_CONFIG = REPO_ROOT / "docker" / "runtime" / "blade-agent-proxy.conf"
RUNTIME_ENTRYPOINT = REPO_ROOT / "docker" / "runtime" / "entrypoint.sh"
RUNTIME_HEALTHCHECK = REPO_ROOT / "docker" / "runtime" / "healthcheck.sh"
CLUSTER_COMPOSE = (
    REPO_ROOT / "cluster_mode" / "examples" / "docker-compose.cluster.yaml"
)
MESS_COMPOSE = REPO_ROOT / "mess_mode" / "examples" / "docker-compose.mess.yaml"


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
        assert 'map $http_upgrade $connection_upgrade {' in config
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
    assert "try_files $uri @blade_agent_backend;" in template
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
        "/api/",
        "/frontend_config/",
        "/socket.io/",
        "/proxy/",
        "/app-proxy/",
        "/ws/",
        "/static/",
    ):
        assert f"location ^~ {prefix}" in template

    assert "proxy_set_header Host $http_host;" in proxy
    assert "proxy_set_header X-Forwarded-Proto $blade_agent_forwarded_proto;" in proxy
    assert "proxy_set_header Upgrade $http_upgrade;" in proxy
    assert "proxy_set_header Connection $connection_upgrade;" in proxy
    assert "proxy_request_buffering off;" in proxy
    assert "proxy_buffering off;" in proxy
    assert "proxy_read_timeout 3600s;" in proxy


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
    assert 'wait -n "$uvicorn_pid" "$nginx_pid"' in entrypoint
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
echo ready >"$FAKE_STATE/uvicorn.ready"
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
            "BLADE_AGENT_INTERNAL_PORT": "18081",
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
        "proxy_pass http://blade_agent_backend/proxy/$session_id/$app_port$request_uri;"
        in config
    )
    assert "server host.docker.internal:8020;" in config
    assert "proxy_set_header Upgrade $http_upgrade;" in config


def test_app_localhost_nginx_routes_published_apps_to_app_proxy() -> None:
    config = APP_LOCALHOST_NGINX_CONFIG.read_text(encoding="utf-8")

    published_server_name = r"server_name ~^(?<app_label>.+)\.app\.ba\.test$;"
    assert published_server_name in config
    assert (
        "proxy_pass http://blade_agent_backend/app-proxy/$app_label$request_uri;"
        in config
    )

    # 沙盒那条(带 -test 的更具体正则)必须排在通配 published 之前,否则会被抢先命中
    sandbox_idx = config.index(r"-test\.app\.ba\.test$")
    published_idx = config.index(r"server_name ~^(?<app_label>.+)\.app\.ba\.test$;")
    assert sandbox_idx < published_idx


def test_app_localhost_nginx_keeps_app_auth_on_app_host() -> None:
    config = APP_LOCALHOST_NGINX_CONFIG.read_text(encoding="utf-8")

    sandbox_idx = config.index(
        r"server_name ~^(?<app_port>[0-9]+)-(?<session_id>.+)-test\.app\.ba\.test$;"
    )
    published_idx = config.index(r"server_name ~^(?<app_label>.+)\.app\.ba\.test$;")
    sandbox_block = config[sandbox_idx:published_idx]
    published_block = config[published_idx:]

    for block in (sandbox_block, published_block):
        assert "location ^~ /api/auth/ {" in block
        assert "proxy_pass http://blade_agent_backend;" in block
        assert "proxy_set_header Host $http_host;" in block


def test_app_localhost_nginx_carves_out_sdk_auth_to_backend() -> None:
    """子域自己的 Casdoor 登录:/api/auth/* 直接转 BA 真路由(两个 server 各一条),
    不进 /proxy、/app-proxy,好让 BA 按子域 Host 拼 redirect_uri、种该子域 cookie。"""
    config = APP_LOCALHOST_NGINX_CONFIG.read_text(encoding="utf-8")
    assert config.count("location ^~ /api/auth/ {") == 2
    # 认证路径整体透传给 BA(proxy_pass 不带 URI,原样带上 /api/auth/...)
    assert "proxy_pass http://blade_agent_backend;" in config
