"""Session manager wiring index and history storage."""

from __future__ import annotations

from blade_agent.host.runner_reads import runner_read

import logging
import zipfile
import hashlib
import json
import os
import re
import shutil
import tempfile
import threading
import time
from uuid import uuid4
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from collections.abc import Callable
from typing import Any, BinaryIO

import sqlalchemy as sa
import yaml
from pydantic import ValidationError
from sqlalchemy import exc as sa_exc

from .context import ContextBuilder
from .channel_context import ChannelContext
from .history import (
    JsonlHistoryStore,
    history_content_digest,
    history_stat_signature,
)
from .history_writes import HistoryWrite
from .index import SessionIndex, SessionInfo
from .modes import ModeManager
from .mcp_sources import private_file_lock, read_sources, replace_credential, save_sources, write_private_json
from .. import db
from ..container_paths import (
    AGENT_WORKSPACE_DIR_NAME,
    CONTAINER_AGENT_HOME,
    container_workspace_path,
    container_group_workspace_path,
)
from ..db_models import SandboxPortPoolRow, SessionRow
from ..paths import register_user_home_path
from ..solutions import (
    BuiltinSolutionRef,
    HubSolutionRef,
    SessionSolutionIdentity,
    SolutionRef,
    SolutionRefError,
    hub_solution_ref_from_id,
    session_solution_identity_from_dict,
    session_solution_identity_to_dict,
    solution_ref_from_dict,
    solution_ref_manifest_id,
)


CURRENT_WORKSPACE_VERSION = 1
_CHANNEL_CONTEXT_MAX_PENDING = 64
_CHANNEL_CONTEXT_TTL_SECONDS = 24 * 60 * 60
_LOCAL_USER_HOME_SAFE_RE = re.compile(r"[^A-Za-z0-9_.-]+")
logger = logging.getLogger(__name__)


def _parse_channel_context(value: Any) -> ChannelContext | None:
    context = value.get("context") if isinstance(value, dict) else None
    if not isinstance(context, dict):
        return None
    try:
        return ChannelContext.model_validate(context)
    except ValidationError:
        # A snapshot saved by an older adapter/server version: drop it instead of failing the run.
        logger.warning("Ignoring channel context with an outdated shape")
        return None


class ChannelContextLimitError(ValueError):
    """A session has too many unconsumed channel context snapshots."""


def _local_user_home_name(user_id: str) -> str:
    return _LOCAL_USER_HOME_SAFE_RE.sub("-", user_id).strip("/.") or "anon"


@dataclass(frozen=True, slots=True)
class SessionConfig:
    model: str | None = None
    enable_thinking: bool | None = None


class LegacySessionLayoutError(RuntimeError):
    """Raised when a session still uses the pre-workspace/.blade layout."""

    def __init__(self, session_id: str) -> None:
        super().__init__(
            f"Session '{session_id}' uses a legacy layout and cannot be opened"
        )
        self.session_id = session_id


class WorkspaceVersionTooNewError(RuntimeError):
    """Raised when a session workspace was created by a newer app version."""

    def __init__(self, session_id: str, version: int) -> None:
        super().__init__(
            f"Session '{session_id}' workspace version {version} is newer than supported "
            f"version {CURRENT_WORKSPACE_VERSION}. Please upgrade Blade Agent."
        )
        self.session_id = session_id
        self.version = version


class SessionManager:
    """Host-level session lifecycle manager."""

    def __init__(
        self,
        workspace: Path,
        *,
        index: SessionIndex | None = None,
        mode_manager: ModeManager | None = None,
        default_model: str = "",
    ) -> None:
        self._workspace = workspace.resolve()
        self._workspace.mkdir(parents=True, exist_ok=True)
        self._index = index or SessionIndex(self._workspace)
        self._index.set_legacy_checker(self.is_legacy_layout)
        self._mode_manager = mode_manager or ModeManager()
        self._default_model = default_model
        self._history_writer: HistoryWrite | None = None
        # user_id → 用户文件目录的 host 路径（由 engine 注册，server 端路径解析使用）
        self._user_home_paths: dict[str, Path] = {}
        # LRU cache: session_id → (store, stat 签名, 内容摘要, JSONL 字节数)
        self._history_cache: OrderedDict[
            str, tuple[JsonlHistoryStore, str, str, int]
        ] = (
            OrderedDict()
        )
        self._history_cache_lock = threading.Lock()
        self._history_cache_generation = 0
        self._history_cache_max = 32
        # 线上历史反序列化后约占文件体积的 3.14 倍。限制文件总量至
        # 80 MB，使缓存常驻内存通常落在约 250 MB 内；单个超大历史不缓存。
        self._history_cache_budget_bytes = 80_000_000
        self._project_workspace_resolver: Callable[[str], str | None] | None = None
        self._port_inventory_resolver: (
            Callable[[str], dict[int, dict[str, str]] | None] | None
        ) = None
        self._execution_workspace_resolver: Callable[[str], str | None] | None = None
        self._workspace_host_path_resolver: Callable[[str, str], Path | None] | None = (
            None
        )

    @property
    def workspace(self) -> Path:
        return self._workspace

    @property
    def index(self) -> SessionIndex:
        return self._index

    @property
    def mode_manager(self) -> ModeManager:
        return self._mode_manager

    def set_history_writer(self, writer: HistoryWrite) -> None:
        """Bind the server-owned R2 transport before accepting session writes."""
        with self._history_cache_lock:
            self._history_writer = writer
            self._history_cache.clear()
            self._history_cache_generation += 1

    def set_default_model(self, model: str) -> None:
        """Update the model used by sessions created without an explicit choice."""
        self._default_model = model

    def migrate_solution_identities(
        self,
        builtin_names: set[str] | frozenset[str],
    ) -> None:
        """One-time migration from legacy IDs and setup files to session identity."""
        self._index.migrate_solution_identities(
            lambda session_id, legacy_id: self._resolve_legacy_solution_identity(
                session_id,
                legacy_id,
                builtin_names=builtin_names,
            )
        )

    def _resolve_legacy_solution_identity(
        self,
        session_id: str,
        legacy_id: str | None,
        *,
        builtin_names: set[str] | frozenset[str],
    ) -> SessionSolutionIdentity | None:
        setup_path = self._session_setup_snapshot_path(session_id)
        setup: dict[str, object] = {}
        try:
            raw_setup = json.loads(setup_path.read_text(encoding="utf-8"))
            if isinstance(raw_setup, dict):
                setup = raw_setup
        except (OSError, ValueError):
            pass

        raw_identity = setup.get("solution_identity")
        if isinstance(raw_identity, dict):
            try:
                return session_solution_identity_from_dict(raw_identity)
            except SolutionRefError:
                logger.warning(
                    "ignoring invalid legacy Solution identity for session %s",
                    session_id,
                )

        ref: SolutionRef | None = None
        raw_ref = setup.get("solution_ref")
        if isinstance(raw_ref, dict):
            try:
                ref = solution_ref_from_dict(raw_ref)
            except SolutionRefError:
                logger.warning(
                    "ignoring invalid legacy solution_ref for session %s",
                    session_id,
                )
        if ref is None:
            registry_id = setup.get("solution_registry_id")
            if isinstance(registry_id, str) and registry_id.strip():
                try:
                    ref = hub_solution_ref_from_id(registry_id)
                except SolutionRefError:
                    logger.warning(
                        "ignoring invalid legacy Hub coordinate for session %s",
                        session_id,
                    )
        snapshot_dir = self.blade_meta_dir(session_id) / "session-solution"
        old_source_dir = self.user_workspace(session_id) / "solution_name"
        if not snapshot_dir.is_dir() and old_source_dir.is_dir():
            try:
                shutil.copytree(old_source_dir, snapshot_dir)
            except OSError:
                logger.warning(
                    "failed to preserve legacy Solution source for session %s",
                    session_id,
                    exc_info=True,
                )
        if ref is None and legacy_id in builtin_names:
            ref = BuiltinSolutionRef(name=legacy_id)

        if isinstance(ref, HubSolutionRef) and snapshot_dir.is_dir():
            self.upgrade_legacy_solution_snapshot_manifest(
                snapshot_dir,
                ref,
                session_id,
            )

        identity = (
            SessionSolutionIdentity.from_source_ref(ref)
            if ref is not None
            else (
                SessionSolutionIdentity.from_snapshot(snapshot_manifest_id)
                if (snapshot_manifest_id := self._snapshot_manifest_id(snapshot_dir))
                else (
                    SessionSolutionIdentity.from_snapshot(legacy_id)
                    if legacy_id
                    else None
                )
            )
        )
        if setup_path.is_file() and identity is not None:
            setup["solution_identity"] = session_solution_identity_to_dict(identity)
            setup.pop("solution_ref", None)
            setup.pop("solution_registry_id", None)
            setup.pop("solution_id", None)
            setup.pop("snapshot_manifest_id", None)
            try:
                self.write_session_setup_snapshot(session_id, setup)
            except OSError:
                # DB identity remains sufficient for runtime recovery. A
                # read-only legacy setup file must not block the whole Server
                # from completing the one-time index migration.
                logger.warning(
                    "failed to rewrite legacy Solution setup for session %s",
                    session_id,
                    exc_info=True,
                )
        return identity

    @staticmethod
    def _snapshot_manifest_id(snapshot_dir: Path) -> str | None:
        try:
            raw = yaml.safe_load(
                (snapshot_dir / "solution.yaml").read_text(encoding="utf-8")
            )
        except (OSError, yaml.YAMLError):
            return None
        if not isinstance(raw, dict):
            return None
        value = raw.get("id")
        return value.strip() if isinstance(value, str) and value.strip() else None

    @staticmethod
    def upgrade_legacy_solution_snapshot_manifest(
        snapshot_dir: Path,
        ref: HubSolutionRef,
        session_id: str,
    ) -> None:
        manifest_path = snapshot_dir / "solution.yaml"
        try:
            raw_manifest = yaml.safe_load(manifest_path.read_text(encoding="utf-8"))
            manifest_id = (
                str(raw_manifest.get("id") or "").strip()
                if isinstance(raw_manifest, dict)
                else ""
            )
        except (OSError, yaml.YAMLError):
            return
        expected = solution_ref_manifest_id(ref)
        if manifest_id == expected:
            return
        if manifest_id != ref.name:
            logger.warning(
                "legacy snapshot identity mismatch for session %s: expected %s, got %s",
                session_id,
                expected,
                manifest_id,
            )
            return
        try:
            raw_manifest["id"] = expected
            temp_path = manifest_path.with_suffix(".yaml.migrating")
            temp_path.write_text(
                yaml.safe_dump(raw_manifest, allow_unicode=True, sort_keys=False),
                encoding="utf-8",
            )
            temp_path.replace(manifest_path)
        except OSError:
            logger.warning(
                "failed to upgrade legacy snapshot manifest for session %s",
                session_id,
                exc_info=True,
            )

    def register_user_home(self, user_id: str, path: Path) -> None:
        """注册用户文件目录的 host 路径，供 server 端路径解析使用。"""
        resolved = path.resolve()
        self._user_home_paths[user_id] = resolved
        register_user_home_path(resolved)

    def set_project_workspace_resolver(
        self, resolver: Callable[[str], str | None] | None
    ) -> None:
        """Register the server-owned Project workspace lookup.

        Host deliberately depends only on this tiny callback so Agent Board remains
        a server concern while every tool still reads one authoritative path.
        """
        self._project_workspace_resolver = resolver

    def set_execution_workspace_resolver(
        self, resolver: Callable[[str], str | None] | None
    ) -> None:
        """Register temporary per-execution workspaces, such as board worktrees."""
        self._execution_workspace_resolver = resolver

    def set_port_inventory_resolver(
        self,
        resolver: Callable[[str], dict[int, dict[str, str]] | None] | None,
    ) -> None:
        """Register the server-owned App Dev port lease snapshot lookup."""
        self._port_inventory_resolver = resolver

    def port_inventory_for_session(
        self, session_id: str
    ) -> dict[int, dict[str, str]] | None:
        if self._port_inventory_resolver is None or not session_id:
            return {}
        return self._port_inventory_resolver(session_id)

    def set_workspace_host_path_resolver(
        self,
        resolver: Callable[[str, str], Path | None] | None,
    ) -> None:
        """Map runtime-native paths to server-local execution identities."""
        self._workspace_host_path_resolver = resolver

    def project_workspace_path(self, session_id: str) -> str | None:
        if self._project_workspace_resolver is None or not session_id:
            return None
        return self._project_workspace_resolver(session_id)

    def execution_workspace_path(self, session_id: str) -> str | None:
        if self._execution_workspace_resolver is None or not session_id:
            return None
        return self._execution_workspace_resolver(session_id)

    def user_home_for_session(self, session_id: str) -> Path | None:
        """查询会话对应的用户文件目录。"""
        session = self._index.get(session_id) if session_id else None
        if session is None or not session.user_id:
            return None
        return self._user_home_paths.get(session.user_id)

    def user_home_for_user(self, user_id: str) -> Path | None:
        """Return an authoritative or local home already selected for this process."""
        return self._user_home_paths.get(user_id)

    def session_root(self, session_id: str) -> Path:
        return self._workspace / session_id

    def user_workspace(self, session_id: str) -> Path:
        return self.session_root(session_id) / "workspace"

    def default_workspace_for_session(self, session_id: str) -> Path | None:
        """返回未解析软链接的默认工作目录，仅用于精确清理该目录本身。"""
        session = self._index.get(session_id) if session_id else None
        return self._persistent_workspace_path(session_id, session)

    def group_workspace(self, user_id: str, group_id: str) -> Path:
        container_group_workspace_path(group_id)  # Validate before joining a host path.
        home = self.user_home_for_user(user_id) or self.local_user_home(user_id)
        parent = home / "Groups"
        path = parent / group_id
        if parent.is_symlink() or path.is_symlink():
            raise ValueError("分组工作目录不能是软链接")
        return path

    def uses_group_workspace(self, session_id: str) -> bool:
        session = self._index.get(session_id)
        return bool(
            session
            and session.chat_group_id
            and session.workspace_path
            == container_group_workspace_path(session.chat_group_id)
        )

    def group_workspace_context(self, session_id: str) -> str | None:
        session = self._index.get(session_id)
        if session is None or not session.user_id:
            return None
        move_path = self.blade_meta_dir(session_id) / "group-move.json"
        move_note = ""
        if not session.chat_group_id and not move_path.exists():
            return None
        if move_path.exists():
            move = json.loads(move_path.read_text(encoding="utf-8"))
            if (
                move["to_group"] == session.chat_group_id
                and move["to"] == session.workspace_path
            ):
                move_note = (
                    f"会话已从分组 {move['from_group'] or '未分组'} 移到 "
                    f"{move['to_group'] or '未分组'}；工作目录已从 {move['from']} "
                    f"切换到 {move['to']}，原文件未迁移。\n"
                )
        return (
            move_note + f"当前分组: {session.chat_group_id or '未分组'}\n"
            f"当前工作目录: {self.workspace_display_path(session_id)}\n"
            "移动分组会切换工作目录，原目录中的文件不会搬迁。"
            "共享目录可能由其他会话同时修改，请根据实际文件内容协作。"
        )

    def local_user_home(self, user_id: str) -> Path:
        """本地/mock 用户文件根目录。

        真实部署会通过 register_user_home() 注册 blade-os 的用户文件目录；
        本地与测试环境没有 blade-os 时，也使用同样的 user home 语义，只是
        host 路径落在仓库 workspace/users/{user_id} 下。
        """
        return self._workspace / "users" / _local_user_home_name(user_id)

    def purge_persistent_user_workspace(self, user_id: str) -> bool:
        """删除该用户的持久 workspace 目录。供"重置我的电脑"调用。

        返回 True 表示目录存在并被删；False 表示目录本来就不存在。
        删除失败抛 OSError，由调用方决定如何上报。
        """
        root = self.user_home_for_user(user_id) or self.local_user_home(user_id)
        if not root.exists():
            return False
        import shutil

        shutil.rmtree(root)
        return True

    def existing_sandbox_workspace_for_session(self, session_id: str) -> Path:
        """Return the local workspace path without creating a missing directory.

        Search reconciliation uses this variant so a service instance cannot
        turn a remotely-owned session into an empty local workspace merely by
        trying to index it.
        """
        session = self._index.get(session_id) if session_id else None
        runtime_path = (
            self.execution_workspace_path(session_id)
            or (session.workspace_path if session is not None else None)
            or self.project_workspace_path(session_id)
        )
        if runtime_path:
            if self._workspace_host_path_resolver is not None:
                host_path = self._workspace_host_path_resolver(session_id, runtime_path)
                if host_path is not None:
                    return host_path
            return self._runtime_path_to_host(runtime_path, session)
        if session is not None and session.user_id:
            user_home = self._user_home_paths.get(session.user_id)
            if user_home is None:
                user_home = self.local_user_home(session.user_id)
            return user_home / AGENT_WORKSPACE_DIR_NAME / session_id
        return self.user_workspace(session_id)

    def sandbox_workspace_for_session(self, session_id: str) -> Path:
        """返回 sandbox / file API 实际使用的权威 workspace root。

        Project resolver 命中时由 Project.workspace_path 接管；否则读取独立
        Session Meta。存储值属于 runtime 命名空间，因此 sandbox 的 /root/...
        在 host 上映射到当前用户 Home。
        """
        session = self._index.get(session_id) if session_id else None
        runtime_path = (
            self.execution_workspace_path(session_id)
            or (session.workspace_path if session is not None else None)
            or self.project_workspace_path(session_id)
        )
        if runtime_path:
            if self._workspace_host_path_resolver is not None:
                host_path = self._workspace_host_path_resolver(
                    session_id,
                    runtime_path,
                )
                if host_path is not None:
                    return host_path
            return self._runtime_path_to_host(runtime_path, session)
        if session is not None and session.user_id:
            user_home = self._user_home_paths.get(session.user_id)
            if user_home is not None:
                path = user_home / AGENT_WORKSPACE_DIR_NAME / session_id
                path.mkdir(parents=True, exist_ok=True)
                return path
            path = (
                self.local_user_home(session.user_id)
                / AGENT_WORKSPACE_DIR_NAME
                / session_id
            )
            path.mkdir(parents=True, exist_ok=True)
            return path
        return self.user_workspace(session_id)

    def _runtime_path_to_host(
        self, runtime_path: str, session: SessionInfo | None
    ) -> Path:
        path = Path(runtime_path)
        if (
            session is not None
            and session.user_id
            and (
                runtime_path == CONTAINER_AGENT_HOME
                or runtime_path.startswith(f"{CONTAINER_AGENT_HOME}/")
            )
        ):
            user_home = self._user_home_paths.get(session.user_id)
            if user_home is None:
                user_home = self.local_user_home(session.user_id)
            relative = runtime_path.removeprefix(CONTAINER_AGENT_HOME).lstrip("/")
            return (user_home / relative).resolve()
        return path.resolve()

    def workspace_display_path(self, session_id: str) -> str:
        """Return the runtime-visible authoritative workspace path."""
        session = self._index.get(session_id) if session_id else None
        execution_path = self.execution_workspace_path(session_id)
        if execution_path:
            return execution_path
        if session is not None and session.workspace_path:
            return session.workspace_path
        project_path = self.project_workspace_path(session_id)
        if project_path:
            return project_path
        return container_workspace_path(session_id)

    def update_workspace_path(
        self, session_id: str, workspace_path: str
    ) -> SessionInfo:
        if self.project_workspace_path(session_id) is not None:
            raise ValueError(
                "当前会话已属于项目，不能切换项目工作目录；请创建或导入另一个项目。"
            )
        updated = self._index.update_workspace_path(session_id, workspace_path)
        if updated is None:
            raise ValueError("会话不存在")
        return updated

    def clear_standalone_workspace_path(self, session_id: str) -> None:
        self._index.update_workspace_path(session_id, None)

    def resource_meta_dir(self, session_id: str) -> Path:
        """Server-owned plugin publication metadata; never bind-mounted to a sandbox."""
        return self._workspace / ".resource-meta" / session_id

    def resource_cache_dir(self, session_id: str) -> Path:
        """Server-owned account cache for non-plugin Hub resources."""
        session = self._index.get(session_id) if session_id else None
        owner = session.user_id if session is not None and session.user_id else session_id
        key = hashlib.sha256(owner.encode("utf-8")).hexdigest()
        return self._workspace / ".resource-cache" / key

    def agent_meta_dir(self, session_id: str) -> Path:
        return self.runtime_state_dir(session_id)

    def runtime_state_dir(self, session_id: str) -> Path:
        session = self._index.get(session_id) if session_id else None
        if session is not None and session.user_id:
            user_home = self._user_home_paths.get(session.user_id)
            if user_home is None:
                user_home = self.local_user_home(session.user_id)
            return user_home / ".blade" / "runtime" / session_id
        return self.session_root(session_id) / ".runtime"

    def runtime_state_display_path(self, session_id: str) -> Path:
        session = self._index.get(session_id) if session_id else None
        if session is not None and session.user_id:
            return Path(CONTAINER_AGENT_HOME) / ".blade" / "runtime" / session_id
        return self.runtime_state_dir(session_id)

    def blade_meta_dir(self, session_id: str) -> Path:
        return self.session_root(session_id) / ".blade"

    def read_mcp_sources(self, session_id: str, *, include_credentials: bool = False) -> list[dict[str, Any]]:
        meta_dir = self.resource_meta_dir(session_id)
        return read_sources(
            meta_dir, meta_dir,
            include_credentials=include_credentials,
        )

    def read_chat_runtime(self, session_id: str, request_id: str) -> tuple[list[dict[str, Any]], bool, ChannelContext | None]:
        meta_dir = self.resource_meta_dir(session_id)
        if not meta_dir.exists():
            return [], False, None
        return (
            read_sources(meta_dir, meta_dir, include_credentials=True),
            (meta_dir / "skip-confirmations").exists(),
            self.consume_channel_context(session_id, request_id),
        )

    def replace_mcp_credential(self, session_id: str, source_id: str, token: str | None) -> None:
        meta_dir = self.resource_meta_dir(session_id)
        with private_file_lock(meta_dir.parent, "mcp-lifecycle.lock"):
            if self._index.get(session_id) is None:
                raise KeyError(session_id)
            replace_credential(meta_dir, meta_dir, source_id, token)

    def save_mcp_sources(self, session_id: str, sources: list[dict[str, Any]]) -> None:
        meta_dir = self.resource_meta_dir(session_id)
        save_sources(meta_dir, meta_dir, sources)

    def save_mcp_catalog(self, session_id: str, catalog: dict[str, dict[str, Any]]) -> None:
        write_private_json(self.resource_meta_dir(session_id) / "mcp-tool-catalog.json", catalog)

    def replace_mcp_catalog(self, session_id: str, catalog: dict[str, dict[str, Any]]) -> None:
        """Swap in a rediscovered tool catalog; the next run loads it."""
        with private_file_lock(self.resource_meta_dir(session_id).parent, "mcp-lifecycle.lock"):
            if self._index.get(session_id) is None:
                raise KeyError(session_id)
            self.save_mcp_catalog(session_id, catalog)

    def read_mcp_catalog(self, session_id: str) -> dict[str, dict[str, Any]]:
        path = self.resource_meta_dir(session_id) / "mcp-tool-catalog.json"
        if not path.exists():
            return {}
        value = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(value, dict):
            raise ValueError("MCP 工具快照无效")
        return value

    def save_skip_confirmations(self, session_id: str) -> None:
        meta_dir = self.resource_meta_dir(session_id)
        meta_dir.mkdir(parents=True, exist_ok=True)
        (meta_dir / "skip-confirmations").touch(mode=0o600, exist_ok=True)

    def skip_confirmations(self, session_id: str) -> bool:
        return (self.resource_meta_dir(session_id) / "skip-confirmations").exists()

    def _channel_context_path(self, session_id: str, request_id: str) -> Path:
        digest = hashlib.sha256(request_id.encode("utf-8")).hexdigest()
        return self.resource_meta_dir(session_id) / "channel-context" / f"{digest}.json"

    def mark_channel_context_queued(self, session_id: str, request_id: str) -> None:
        path = self._channel_context_path(session_id, request_id)
        with private_file_lock(self.resource_meta_dir(session_id).parent, "mcp-lifecycle.lock"):
            if self._index.get(session_id) is None or not path.parent.exists():
                return
            with private_file_lock(path.parent, "channel-context.lock"):
                try:
                    value = json.loads(path.read_text(encoding="utf-8"))
                except FileNotFoundError:
                    return
                if isinstance(value, dict) and isinstance(value.get("context"), dict):
                    write_private_json(path, {**value, "queued": True})

    def write_channel_context(self, session_id: str, request_id: str, context: ChannelContext | None) -> None:
        path = self._channel_context_path(session_id, request_id)
        with private_file_lock(self.resource_meta_dir(session_id).parent, "mcp-lifecycle.lock"):
            if self._index.get(session_id) is None:
                raise KeyError(session_id)
            if context is None and not path.parent.exists():
                return
            with private_file_lock(path.parent, "channel-context.lock"):
                if context is None:
                    path.unlink(missing_ok=True)
                    return
                cutoff = time.time() - _CHANNEL_CONTEXT_TTL_SECONDS
                pending = []
                for entry in path.parent.glob("*.json"):
                    try:
                        if entry.stat().st_mtime < cutoff:
                            value = json.loads(entry.read_text(encoding="utf-8"))
                            if not (isinstance(value, dict) and value.get("queued") is True):
                                entry.unlink(missing_ok=True)
                                continue
                        if len(entry.stem) == 64 and all(char in "0123456789abcdef" for char in entry.stem):
                            pending.append(entry)
                    except FileNotFoundError:
                        continue
                if path not in pending and len(pending) >= _CHANNEL_CONTEXT_MAX_PENDING:
                    raise ChannelContextLimitError("未处理的渠道消息过多，请稍后重试")
                try:
                    current = json.loads(path.read_text(encoding="utf-8"))
                except FileNotFoundError:
                    current = None
                queued = isinstance(current, dict) and current.get("queued") is True
                write_private_json(path, {"context": context.model_dump(mode="json"), "queued": queued})

    def read_channel_context(self, session_id: str, request_id: str) -> ChannelContext | None:
        path = self._channel_context_path(session_id, request_id)
        try:
            age = time.time() - path.stat().st_mtime
            value = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return None
        if age > _CHANNEL_CONTEXT_TTL_SECONDS and not (isinstance(value, dict) and value.get("queued") is True):
            path.unlink(missing_ok=True)
            return None
        return _parse_channel_context(value)

    def consume_channel_context(self, session_id: str, request_id: str) -> ChannelContext | None:
        if not request_id:
            return None
        path = self._channel_context_path(session_id, request_id)
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return None
        if isinstance(value, dict) and value.get("queued") is True:
            # A claimed queue item may return to pending after a server restart.
            return _parse_channel_context(value)
        claimed = path.with_name(f".channel-context.{uuid4().hex}.json")
        try:
            os.replace(path, claimed)
        except FileNotFoundError:
            return None
        try:
            age = time.time() - claimed.stat().st_mtime
            value = json.loads(claimed.read_text(encoding="utf-8"))
            if age > _CHANNEL_CONTEXT_TTL_SECONDS and not (isinstance(value, dict) and value.get("queued") is True):
                return None
            return _parse_channel_context(value)
        finally:
            claimed.unlink(missing_ok=True)

    def skill_root(self, session_id: str) -> Path:
        return self.runtime_state_dir(session_id) / "skills"

    def sandbox_skill_root(self, session_id: str) -> Path:
        """会话 Skill 的 runtime 运行副本，不写入用户 Workspace。"""
        return self.skill_root(session_id)

    def artifacts_dir(self, session_id: str) -> Path:
        return self.agent_meta_dir(session_id) / "artifacts"

    def artifacts_display_path(self, session_id: str) -> Path:
        return self.runtime_state_display_path(session_id) / "artifacts"

    def bg_logs_dir(self, session_id: str) -> Path:
        return self.agent_meta_dir(session_id) / "bg_logs"

    def bg_tasks_dir(self, session_id: str) -> Path:
        return self.agent_meta_dir(session_id) / "bg_tasks"

    def workspace_version_file(self, session_id: str) -> Path:
        return self.agent_meta_dir(session_id) / "version"

    def history_dir(self, session_id: str) -> Path:
        return self.blade_meta_dir(session_id) / "history"

    def session_dir(self, session_id: str) -> Path:
        return self.session_root(session_id)

    def history_store(self, session_id: str) -> JsonlHistoryStore:
        session_file = self.history_dir(session_id) / "session.jsonl"
        # 缓存命中要同时确认 stat 与内容：只用文件大小会漏掉同尺寸改写，只用
        # size+mtime 也会在同一时间戳粒度内漏掉（truncate、导入覆盖、原地改写）。
        # 摘要在确认命中时才计算，因此追加写入这类未命中路径不会多读文件（#2581 D）。
        while True:
            # Only process-local cache bookkeeping is locked; history I/O must
            # not block other sessions, invalidation, or writer replacement.
            with self._history_cache_lock:
                cached = self._history_cache.get(session_id)
                generation = self._history_cache_generation
                writer = self._history_writer
            current_signature = history_stat_signature(session_file)
            if cached is not None:
                store, cached_signature, cached_digest, _cached_size = cached
                if (
                    cached_signature == current_signature
                    and history_content_digest(session_file) == cached_digest
                ):
                    with self._history_cache_lock:
                        if (
                            generation != self._history_cache_generation
                            or self._history_cache.get(session_id) is not cached
                        ):
                            continue
                        self._history_cache.move_to_end(session_id)
                        return store

            # 摘要和 store 自己的读取前签名都不能领先于快照；并发写入时允许多一次
            # 未命中，不能用加载后的 stat 把陈旧内容标成新快照。
            loaded_digest = history_content_digest(session_file)
            store = JsonlHistoryStore(
                self.session_root(session_id),
                history_dir=self.history_dir(session_id),
                session_id=session_id,
                history_writer=writer,
            )
            loaded_signature = store.source_signature
            loaded_size = (
                int(loaded_signature.partition(":")[0])
                if loaded_signature != "missing"
                else 0
            )
            with self._history_cache_lock:
                # Invalidation can happen during a miss too. Never republish a
                # snapshot (or writer binding) loaded before that invalidation.
                if generation != self._history_cache_generation:
                    continue
                self._history_cache[session_id] = (
                    store, loaded_signature, loaded_digest, loaded_size
                )
                self._history_cache.move_to_end(session_id)
                cached_bytes = sum(item[3] for item in self._history_cache.values())
                while (
                    len(self._history_cache) > self._history_cache_max
                    or (
                        len(self._history_cache) > 1
                        and cached_bytes > self._history_cache_budget_bytes
                    )
                ):
                    _, evicted = self._history_cache.popitem(last=False)
                    cached_bytes -= evicted[3]
                return store

    def invalidate_history_cache(self, session_id: str) -> None:
        with self._history_cache_lock:
            self._history_cache.pop(session_id, None)
            self._history_cache_generation += 1

    def import_history(
        self, session_id: str, history: BinaryIO, *,
        children: dict[str, BinaryIO] | None = None,
        assets: dict[str, BinaryIO] | None = None,
    ) -> None:
        """Stage streams for the single Go-owned history import operation."""
        if self._history_writer is None:
            raise RuntimeError("Import requires the R2 history writer")
        stage = self.blade_meta_dir(session_id) / f".history-import-{uuid4().hex}.zip"
        created = False
        try:
            # One source descriptor stays readable if the RPC loses its caller.
            # Never expose a caller-selected path or a large JSON byte payload.
            fd = os.open(stage, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            created = True
            with os.fdopen(fd, "wb") as output, zipfile.ZipFile(output, "w") as archive:
                streams = {"session.jsonl": history}
                streams.update({f"subagents/{name}": stream for name, stream in (children or {}).items()})
                streams.update(assets or {})
                for name, stream in streams.items():
                    with archive.open(name, "w", force_zip64=True) as target:
                        shutil.copyfileobj(stream, target)
            self._history_writer(session_id, "import", {"archive": stage.name})
        finally:
            self.invalidate_history_cache(session_id)
            if created:
                try:
                    stage.unlink(missing_ok=True)
                except OSError:
                    # A disconnected reader may still hold the file on Windows.
                    # Cleanup must not hide the import result; never truncate it.
                    logger.warning("Unable to remove history import staging file %s", stage, exc_info=True)

    def reset_history(self, session_id: str, *, clear_skills: bool = True) -> None:
        """Recreate the test history without ever deleting its lock sidecar."""
        session = self._index.get(session_id)
        if session is None:
            raise ValueError(f"Session '{session_id}' not found")
        config = self.get_session_config(session_id)
        from datetime import datetime, timezone
        header = {
            "kind": "session_header", "id": session_id,
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "model": config.model, "intent": session.intent,
        }
        if config.enable_thinking is not None:
            header["enable_thinking"] = config.enable_thinking
        if self._history_writer is None:
            raise RuntimeError("Reset requires the R2 history writer")
        try:
            self._history_writer(session_id, "reset", {
                "header": header, "clear_skills": clear_skills,
                "skills_path": str(self.sandbox_skill_root(session_id)),
            })
        finally:
            self.invalidate_history_cache(session_id)

    def context_builder(self, session_id: str) -> ContextBuilder:
        return ContextBuilder(self.history_store(session_id))

    def is_legacy_layout(self, session_id: str) -> bool:
        required_paths = (
            self.user_workspace(session_id),
            self.blade_meta_dir(session_id),
        )
        return any(not path.is_dir() for path in required_paths)

    def assert_modern_layout(self, session_id: str) -> None:
        if self.is_legacy_layout(session_id):
            raise LegacySessionLayoutError(session_id)
        version = self.read_workspace_version(session_id)
        if version > CURRENT_WORKSPACE_VERSION:
            raise WorkspaceVersionTooNewError(session_id, version)
        self.heal_session_layout(session_id)

    def heal_session_layout(self, session_id: str) -> None:
        for path in (
            self.user_workspace(session_id),
            self.skill_root(session_id),
            self.artifacts_dir(session_id),
            self.bg_logs_dir(session_id),
            self.bg_tasks_dir(session_id),
            self.history_dir(session_id),
            self.blade_meta_dir(session_id) / "forks",
            self.blade_meta_dir(session_id) / "trace",
        ):
            path.mkdir(parents=True, exist_ok=True)
        self.write_workspace_version(session_id)

    def read_workspace_version(self, session_id: str) -> int:
        path = self.workspace_version_file(session_id)
        try:
            return int(path.read_text(encoding="utf-8").strip())
        except (OSError, ValueError):
            return 0

    def write_workspace_version(self, session_id: str) -> None:
        path = self.workspace_version_file(session_id)
        if path.exists():
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"{CURRENT_WORKSPACE_VERSION}\n", encoding="utf-8")

    def create_session(
        self,
        session_id: str,
        intent: str,
        *,
        user_id: str | None = None,
        model: str | None = None,
        enable_thinking: bool | None = None,
        solution_id: str | None = None,
        solution_ref: SolutionRef | None = None,
        solution_identity: SessionSolutionIdentity | None = None,
        biz_role_id: str | None = None,
        template_id: str | None = None,
        primary_skill_id: str | None = None,
        memory_enabled: bool = True,
        is_headless: bool = False,
        session_env: dict[str, str] | None = None,
        compaction_ratio: float | None = None,
        disable_tools: tuple[str, ...] | list[str] | None = None,
        workspace_path: str | None = None,
        materialize_workspace: bool = True,
        ba_version: str | None = None,
        sandbox_version: str | None = None,
        chat_group_id: str | None = None,
    ) -> tuple[SessionInfo, JsonlHistoryStore]:
        # SessionIndex needs the two top-level directories to exist when it
        # computes the legacy flag. Runtime state, however, depends on the
        # persisted user_id and must therefore be created after the row.
        self.user_workspace(session_id).mkdir(parents=True, exist_ok=True)
        self.blade_meta_dir(session_id).mkdir(parents=True, exist_ok=True)
        info = self._index.create(
            session_id,
            intent,
            user_id=user_id,
            solution_id=solution_id,
            solution_ref=solution_ref,
            solution_identity=solution_identity,
            biz_role_id=biz_role_id,
            template_id=template_id,
            model=model or self._default_model or None,
            primary_skill_id=primary_skill_id,
            memory_enabled=memory_enabled,
            is_persistent=True,
            is_headless=is_headless,
            session_env=session_env,
            compaction_ratio=compaction_ratio,
            workspace_path=workspace_path
            or (
                (container_group_workspace_path(chat_group_id) if chat_group_id else container_workspace_path(session_id))
                if user_id
                else str(self.user_workspace(session_id).resolve())
            ),
            disable_tools=disable_tools,
            ba_version=ba_version,
            sandbox_version=sandbox_version,
            chat_group_id=chat_group_id,
        )
        self.heal_session_layout(session_id)
        if materialize_workspace:
            self.sandbox_workspace_for_session(session_id).mkdir(
                parents=True,
                exist_ok=True,
            )
        history = self.history_store(session_id)
        history.create_header(
            session_id=session_id,
            model=model or self._default_model or None,
            intent=intent,
            enable_thinking=enable_thinking,
        )
        return info, history

    def _session_setup_snapshot_path(self, session_id: str) -> Path:
        return self.blade_meta_dir(session_id) / "session-setup.json"

    def read_sandbox_ports(self, session_id: str) -> list[dict[str, int]]:
        """读取当前会话所属用户可用的完整端口块。"""
        return self._read_sandbox_ports(session_id)

    def read_user_sandbox_ports(self, session_id: str) -> list[dict[str, int]]:
        """读取用户端口块，供 per-user 容器在创建时一次性 publish。"""
        return self._read_sandbox_ports(session_id)

    def _preview_url_path(self, session_id: str) -> Path:
        return self.blade_meta_dir(session_id) / "preview.json"

    def write_preview_url(self, session_id: str, url: str) -> None:
        """原子保存当前会话实际启动的预览地址。"""
        import json as _json

        path = self._preview_url_path(session_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=path.parent,
                prefix=f".{path.name}.",
                suffix=".tmp",
                delete=False,
            ) as tmp_file:
                tmp_path = Path(tmp_file.name)
                tmp_file.write(_json.dumps({"url": url}, ensure_ascii=False, indent=2))
                tmp_file.flush()
                os.fsync(tmp_file.fileno())
            os.replace(tmp_path, path)
        except Exception:
            if tmp_path is not None and tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
            raise

    def read_preview_url(self, session_id: str) -> str | None:
        """读取当前会话最后一次登记的实际预览地址。"""
        import json as _json

        path = self._preview_url_path(session_id)
        if not path.exists():
            return None
        try:
            payload = _json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        url = payload.get("url") if isinstance(payload, dict) else None
        return url if isinstance(url, str) and url else None

    def _read_sandbox_ports(self, session_id: str) -> list[dict[str, int]]:
        db_path = self._workspace / ".sessions.db"
        if db.is_sqlite(db_path) and not db_path.exists():
            return []
        try:
            with db.get_sessionmaker(db_path)() as s:
                user_id = s.execute(
                    sa.select(SessionRow.user_id).where(SessionRow.id == session_id)
                ).scalar_one_or_none()
                if not user_id:
                    return []
                rows = s.execute(
                    sa.select(SandboxPortPoolRow.host_port)
                    .where(
                        SandboxPortPoolRow.host_id == db.get_host_id(),
                        SandboxPortPoolRow.user_id == user_id,
                    )
                    .order_by(SandboxPortPoolRow.host_port)
                ).all()
        except sa_exc.DBAPIError:
            return []
        return [
            {"host_port": int(row[0]), "container_port": int(row[0])}
            for row in rows
            if row[0] is not None
        ]

    def write_session_setup_snapshot(
        self,
        session_id: str,
        snapshot: dict[str, Any],
    ) -> None:
        import json as _json

        path = self._session_setup_snapshot_path(session_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=path.parent,
                prefix=f".{path.name}.",
                suffix=".tmp",
                delete=False,
            ) as tmp_file:
                tmp_path = Path(tmp_file.name)
                tmp_file.write(_json.dumps(snapshot, ensure_ascii=False, indent=2))
                tmp_file.flush()
                os.fsync(tmp_file.fileno())
            os.replace(tmp_path, path)
        except Exception:
            if tmp_path is not None and tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
            raise

    def read_session_setup_snapshot(self, session_id: str) -> dict[str, Any] | None:
        import json as _json

        path = self._session_setup_snapshot_path(session_id)
        if not path.exists():
            return None
        try:
            loaded = _json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        return loaded if isinstance(loaded, dict) else None

    # ------------------------------------------------------------------
    # v2: 主 skill 配置快照（ship-attack 页面骨架的真相源）
    # ------------------------------------------------------------------
    def _primary_skill_snapshot_path(self, session_id: str) -> Path:
        return self.blade_meta_dir(session_id) / "primary-skill.json"

    def write_primary_skill_snapshot(
        self,
        session_id: str,
        snapshot: dict[str, Any],
    ) -> None:
        """把主 skill 配置快照持久化到 session_root/.blade/primary-skill.json。

        不存在路径会被 mkdir 创建；已存在时覆盖。json 采用 UTF-8 + indent=2
        方便人工查看，性能不敏感（每个 session 只写一次）。
        """
        import json as _json

        path = self._primary_skill_snapshot_path(session_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=path.parent,
                prefix=f".{path.name}.",
                suffix=".tmp",
                delete=False,
            ) as tmp_file:
                tmp_path = Path(tmp_file.name)
                tmp_file.write(_json.dumps(snapshot, ensure_ascii=False, indent=2))
                tmp_file.flush()
                os.fsync(tmp_file.fileno())
            os.replace(tmp_path, path)
        except Exception:
            if tmp_path is not None and tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
            raise

    def read_primary_skill_snapshot(self, session_id: str) -> dict[str, Any] | None:
        """读取 session 的主 skill 快照；不存在或损坏返回 None（由调用方回退）。"""
        import json as _json

        path = self._primary_skill_snapshot_path(session_id)
        if not path.exists():
            return None
        try:
            loaded = _json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        return loaded if isinstance(loaded, dict) else None

    def get_mode(self, session_id: str, *, branch_tip: str | None = None) -> str:
        return self._mode_manager.get_mode(self.history_store(session_id), branch_tip)

    @runner_read
    def get_session_config(self, session_id: str) -> SessionConfig:
        header = self.history_store(session_id).session_header() or {}
        # Index model (user's latest selection) takes precedence over header
        index_info = self._index.get(session_id)
        index_model = getattr(index_info, "model", None) if index_info else None
        header_model = header.get("model")
        model = index_model or header_model
        enable_thinking = header.get("enable_thinking")
        return SessionConfig(
            model=(
                str(model) if model not in (None, "") else (self._default_model or None)
            ),
            enable_thinking=(
                bool(enable_thinking) if isinstance(enable_thinking, bool) else None
            ),
        )

    def next_sequence(self, session_id: str) -> int:
        return self._index.next_sequence(session_id)

    def current_sequence(self, session_id: str) -> int:
        return self._index.current_sequence(session_id)

    def update_replay_state(
        self,
        session_id: str,
        replay_state: dict[str, object] | None,
    ) -> None:
        self._index.update_replay_state(session_id, replay_state)

    def merge_replay_state(
        self,
        session_id: str,
        merge: Callable[[dict[str, object]], dict[str, object] | None],
    ) -> dict[str, object] | None:
        return self._index.merge_replay_state(session_id, merge)

    def update_intent(self, session_id: str, intent: str) -> None:
        self._index.update_intent(session_id, intent)

    def update_chat_group_id(
        self, session_id: str, chat_group_id: str | None
    ) -> SessionInfo | None:
        current = self._index.get(session_id)
        if current is None:
            return None
        target = (
            container_group_workspace_path(chat_group_id)
            if chat_group_id
            else container_workspace_path(session_id)
        )
        move = {
            "from_group": current.chat_group_id,
            "to_group": chat_group_id,
            "from": current.workspace_path,
            "to": target,
        }
        path = self.blade_meta_dir(session_id) / "group-move.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(".tmp")
        temporary.write_text(json.dumps(move, ensure_ascii=False), encoding="utf-8")
        temporary.replace(path)
        return self._index.update_chat_group_id(
            session_id,
            chat_group_id,
            workspace_path=target,
        )

    def update_model(self, session_id: str, model: str) -> None:
        self._index.update_model(session_id, model)

    def update_session_env(
        self, session_id: str, session_env: dict[str, str]
    ) -> SessionInfo | None:
        return self._index.update_session_env(session_id, session_env)

    def update_user_tool_disabled(
        self, user_id: str, tool_name: str, disabled: bool
    ) -> int:
        return self._index.update_user_tool_disabled(user_id, tool_name, disabled)

    def _persistent_workspace_path(
        self,
        session_id: str,
        session: SessionInfo | None,
    ) -> Path | None:
        if session is None or not session.user_id:
            return None
        user_home = self._user_home_paths.get(session.user_id)
        if user_home is None:
            user_home = self.local_user_home(session.user_id)
        return user_home / AGENT_WORKSPACE_DIR_NAME / session_id

    @staticmethod
    def _remove_path(path: Path) -> None:
        if path.is_symlink() or path.is_file():
            path.unlink()
            return
        if path.exists():
            shutil.rmtree(path, onexc=SessionManager._chmod_and_retry_remove)

    @staticmethod
    def _chmod_and_retry_remove(function, path: str, excinfo) -> None:
        if not isinstance(excinfo, PermissionError):
            raise excinfo
        target = Path(path)
        try:
            target.parent.chmod(0o700)
            if not target.is_symlink():
                target.chmod(0o700 if target.is_dir() else 0o600)
            function(path)
        except Exception:
            raise excinfo

    @staticmethod
    def _remove_empty_dir(path: Path) -> None:
        try:
            path.rmdir()
        except OSError:
            pass

    def _remove_path_best_effort(self, path: Path, *, label: str) -> None:
        try:
            self._remove_path(path)
        except OSError:
            logger.warning("删除 %s 失败，保留残留文件: %s", label, path, exc_info=True)

    def delete_session(self, session_id: str, *, runtime_generation: int | None = None, expected_chat_group_id: str | None = None) -> bool:
        if self._history_writer is None:
            raise RuntimeError("Delete requires the R2 history writer")
        self.invalidate_history_cache(session_id)
        payload: dict[str, Any] = {}
        if runtime_generation is not None:
            payload["runtime_generation"] = runtime_generation
        if expected_chat_group_id is not None:
            payload["expected_chat_group_id"] = expected_chat_group_id
        return bool(self._history_writer(session_id, "delete", payload).get("deleted"))

    def purge_session_files(self, session_id: str, runtime_state: Path) -> None:
        """Remove files in the owning writer after the runtime is stopped."""
        if self._history_writer is None:
            raise RuntimeError("Purge requires the R2 history writer")
        self.invalidate_history_cache(session_id)
        self._history_writer(session_id, "purge", {"runtime_state": str(runtime_state)})
