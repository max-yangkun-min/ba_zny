"""进程级共享的 Docker 客户端。

provider、reaper、后端代理（浏览器镜像按需推导端点）都只需要同一个客户端；
`docker.from_env()` 每次都会新建连接池，集中在这里懒初始化一次。
"""

from __future__ import annotations

import threading
from typing import Any

from ._docker_stats import instrument_docker_client

_client: Any = None
_lock = threading.Lock()


def get_process_docker_client() -> Any:
    """返回进程内唯一的 Docker 客户端；连不上 daemon 时抛 docker 自己的异常。"""
    global _client
    if _client is None:
        import docker

        with _lock:
            if _client is None:
                _client = instrument_docker_client(docker.from_env())
    return _client
