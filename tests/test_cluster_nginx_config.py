from __future__ import annotations

from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[1]
NGINX_CONFIG = REPO_ROOT / "cluster_mode" / "nginx" / "ba-nginx.conf"


def test_cluster_nginx_proxies_backend_entrypoints() -> None:
    config = NGINX_CONFIG.read_text(encoding="utf-8")

    for prefix in ("/api/", "/frontend_config/", "/socket.io/"):
        location_start = config.index(f"location ^~ {prefix}")
        location_end = config.index("\n    }\n", location_start)
        location_block = config[location_start:location_end]

        assert "proxy_pass http://host.docker.internal:8021;" in location_block
        assert "proxy_set_header Host $http_host;" in location_block
