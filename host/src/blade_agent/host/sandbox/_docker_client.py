"""进程级共享的 Docker 客户端。

provider、reaper、后端代理（浏览器镜像按需推导端点）都只需要同一个客户端；
`docker.from_env()` 每次都会新建连接池，集中在这里懒初始化一次。
"""

from __future__ import annotations

import threading
from typing import Any

from ._docker_stats import instrument_docker_client
from ._docker_threads import DOCKER_API_MAX_WORKERS

_client: Any = None
_lock = threading.Lock()


def get_process_docker_client() -> Any:
    """返回进程内唯一的 Docker 客户端；连不上 daemon 时抛 docker 自己的异常。"""
    global _client
    if _client is None:
        import docker

        with _lock:
            if _client is None:
                # SDK 默认 max_pool_size=10。Docker 调用现在跑在
                # DOCKER_API_MAX_WORKERS 个线程上，连接池不跟着放大的话，
                # 线程刚从 executor 拿到位置就又堵在 urllib3 上——排队只是下移
                # 一层，而且 urllib3 会为超出的请求反复新建再丢弃连接，只在日志
                # 里留一行 "Connection pool is full"。两个数必须一起改。
                _client = instrument_docker_client(
                    docker.from_env(max_pool_size=DOCKER_API_MAX_WORKERS)
                )
    return _client
