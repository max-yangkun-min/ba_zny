"""LLM 请求体的文件存储。

为什么不放在库里
----------------

``llm_payloads`` 的唯一约束 ``uq_payloads_session_loop`` 决定了一个 (session, loop)
只有一行，于是每次 LLM 调用都要把 ``request_body`` ——**当前这一刻的全量消息历史**
—— 整行重写一遍。第 N 轮写 O(N) 字节，单会话累计 O(N²)，而这些字节全部进
SQLite 的 WAL，和会话索引、看板、用户表共用同一份 WAL 与 checkpoint。

线上表现是：一个只给内部调试页 ``/debug/:sessionId`` 用的功能，把主库 WAL 顶到
三万多帧，checkpoint 追不上，最后连 ``SELECT user_id, shared FROM sessions``
这种 16 行的查询都开始失败。

搬到文件之后，每轮进库的只剩几百字节元数据。O(N²) 字节仍然要落盘，但落的是
一次覆盖写，不进 WAL、不参与 checkpoint、不阻塞任何 SQLite 读。

为什么不放会话目录
------------------

会话目录会整个 bind mount 进沙盒（见 ``sandbox.py`` 的 ``container_session_dir``），
而请求体里有完整的 system prompt 和工具定义。放在 ``workspace/.payloads/`` 下和
``.sessions.db`` 同级，不落在任何挂载里。
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import tempfile
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

BODY_DIR_NAME = ".payloads"


class PayloadBodyStore:
    """按 ``<root>/<session_id>/<payload_id>.json`` 存取请求体。

    所有方法对缺失文件都返回空值而不抛：调试数据不是运行链路，读不到应当退化成
    "这条没有正文"，不能让调试页把会话页面一起带崩。
    """

    def __init__(self, root: Path) -> None:
        self._root = Path(root)

    @classmethod
    def for_workspace(cls, workspace: Path) -> "PayloadBodyStore":
        return cls(Path(workspace) / BODY_DIR_NAME)

    @property
    def root(self) -> Path:
        return self._root

    def _session_dir(self, session_id: str) -> Path:
        return self._root / _safe_segment(session_id)

    def path_for(self, session_id: str, payload_id: str) -> Path:
        return self._session_dir(session_id) / f"{_safe_segment(payload_id)}.json"

    def write(self, session_id: str, payload_id: str, body: dict[str, Any]) -> None:
        """原子覆盖写。写失败只告警——丢一条调试正文，不该让 LLM 调用失败。"""
        target = self.path_for(session_id, payload_id)
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            # 同目录建临时文件再 rename：跨目录 rename 可能跨设备而失败，
            # 同目录内 rename 在 POSIX 上是原子的，读侧不会看到半截 JSON。
            handle, tmp_name = tempfile.mkstemp(
                dir=str(target.parent), prefix=".tmp-", suffix=".json"
            )
            try:
                with os.fdopen(handle, "w", encoding="utf-8") as stream:
                    json.dump(body, stream, ensure_ascii=False)
                os.replace(tmp_name, target)
            except BaseException:
                Path(tmp_name).unlink(missing_ok=True)
                raise
        except OSError:
            logger.warning(
                "payload body write failed for %s/%s", session_id, payload_id,
                exc_info=True,
            )

    def read(self, session_id: str, payload_id: str) -> dict[str, Any] | None:
        path = self.path_for(session_id, payload_id)
        try:
            with path.open("r", encoding="utf-8") as stream:
                loaded = json.load(stream)
        except FileNotFoundError:
            return None
        except (OSError, ValueError):
            logger.warning(
                "payload body read failed for %s/%s", session_id, payload_id,
                exc_info=True,
            )
            return None
        return loaded if isinstance(loaded, dict) else None

    def delete(self, session_id: str, payload_id: str) -> None:
        try:
            self.path_for(session_id, payload_id).unlink(missing_ok=True)
        except OSError:
            logger.warning(
                "payload body delete failed for %s/%s", session_id, payload_id,
                exc_info=True,
            )

    def purge_session(self, session_id: str) -> None:
        """删掉整个会话的正文目录；会话删除和清理脚本都走这里。"""
        try:
            shutil.rmtree(self._session_dir(session_id), ignore_errors=True)
        except OSError:
            logger.warning(
                "payload body purge failed for %s", session_id, exc_info=True
            )


def _safe_segment(value: str) -> str:
    """会话 id 和 payload id 都来自内部生成，但路径拼接不接受未经检查的输入。

    分隔符、``..`` 和空值一律拒绝——一个能穿出 ``.payloads`` 的 id 会让清理动作
    删到别的目录。
    """
    segment = (value or "").strip()
    if not segment or segment in {".", ".."} or "/" in segment or "\\" in segment:
        raise ValueError(f"invalid payload path segment: {value!r}")
    if segment.startswith("."):
        raise ValueError(f"invalid payload path segment: {value!r}")
    return segment
