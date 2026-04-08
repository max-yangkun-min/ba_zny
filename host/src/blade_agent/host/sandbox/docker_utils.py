"""Utilities shared by the Docker sandbox provider."""

from __future__ import annotations

import logging
import shlex
from typing import Any

logger = logging.getLogger(__name__)


def close_docker_stream(output_gen: Any) -> None:
    """Close a docker-py streaming generator and its underlying socket."""
    response = getattr(output_gen, "_response", None)
    if response is not None:
        raw = getattr(response, "raw", None)
        if raw is not None:
            sock = getattr(raw, "_fp", None) or getattr(raw, "fp", None)
            if sock is not None:
                close_sock = getattr(sock, "close", None)
                if callable(close_sock):
                    try:
                        close_sock()
                    except Exception:
                        logger.debug("关闭 Docker stream 底层 socket 失败", exc_info=True)
        resp_close = getattr(response, "close", None)
        if callable(resp_close):
            try:
                resp_close()
            except Exception:
                logger.debug("关闭 Docker stream response 失败", exc_info=True)

    close = getattr(output_gen, "close", None)
    if callable(close):
        try:
            close()
        except Exception:
            logger.debug("关闭 Docker stream generator 失败", exc_info=True)


def shell_quote(value: str) -> str:
    return shlex.quote(value)


def unwrap_exec_id(resp: Any) -> str:
    if isinstance(resp, str):
        return resp
    if isinstance(resp, dict):
        exec_id = resp.get("Id")
        if isinstance(exec_id, str) and exec_id:
            return exec_id
    raise ValueError(f"无法解析 exec id: {resp!r}")
