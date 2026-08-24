from __future__ import annotations

from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[1]
CLUSTER_NGINX_CONFIG = REPO_ROOT / "cluster_mode" / "nginx" / "ba-nginx.conf"
MESS_NGINX_CONFIG = REPO_ROOT / "mess_mode" / "nginx" / "ba-nginx.conf"
APP_LOCALHOST_NGINX_CONFIG = REPO_ROOT / "docker" / "nginx" / "app-localhost.conf"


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


def test_app_localhost_nginx_routes_parent_app_domain_to_backend() -> None:
    config = APP_LOCALHOST_NGINX_CONFIG.read_text(encoding="utf-8")

    parent_idx = config.index("server_name app.ba.test;")
    sandbox_idx = config.index(
        r"server_name ~^(?<app_port>[0-9]+)-(?<session_id>.+)-test\.app\.ba\.test$;"
    )
    published_idx = config.index(r"server_name ~^(?<app_label>.+)\.app\.ba\.test$;")
    parent_block = config[parent_idx:sandbox_idx]

    assert parent_idx < published_idx
    assert "location ^~ /api/auth/ {" in parent_block
    assert "proxy_pass http://blade_agent_backend;" in parent_block
    assert "location = /app-auth/logout {" in parent_block
    assert "proxy_pass http://blade_agent_backend/app-auth/logout;" in parent_block
    assert "proxy_pass http://blade_agent_backend/app-auth/root;" in parent_block
    assert "proxy_set_header Host $http_host;" in parent_block


def test_app_localhost_nginx_keeps_app_auth_on_app_host() -> None:
    config = APP_LOCALHOST_NGINX_CONFIG.read_text(encoding="utf-8")

    sandbox_idx = config.index(
        r"server_name ~^(?<app_port>[0-9]+)-(?<session_id>.+)-test\.app\.ba\.test$;"
    )
    published_idx = config.index(r"server_name ~^(?<app_label>.+)\.app\.ba\.test$;")
    sandbox_block = config[sandbox_idx:published_idx]
    published_block = config[published_idx:]

    for block in (sandbox_block, published_block):
        assert "location = /api/auth/login {" in block
        assert "location ^~ /api/auth/oauth/ {" in block
        assert "location ^~ /api/auth/ {" not in block
        assert "proxy_pass http://blade_agent_backend;" in block
        assert "proxy_set_header Host $http_host;" in block


def test_app_localhost_nginx_does_not_expose_auth_me_on_app_subdomains() -> None:
    """子域不完整透传 /api/auth/*,避免 app origin 读取 /api/auth/me 的 bearer token。"""
    config = APP_LOCALHOST_NGINX_CONFIG.read_text(encoding="utf-8")
    assert config.count("location ^~ /api/auth/ {") == 1
    assert config.count("location = /api/auth/login {") == 2
    assert config.count("location ^~ /api/auth/oauth/ {") == 2
