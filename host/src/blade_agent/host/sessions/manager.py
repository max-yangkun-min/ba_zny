"""Session manager wiring index and history storage."""

from __future__ import annotations

import logging
import os
import re
import shutil
import tempfile
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import sqlalchemy as sa
from sqlalchemy import exc as sa_exc

from .context import ContextBuilder
from .history import JsonlHistoryStore
from .index import SessionIndex, SessionInfo
from .modes import ModeManager
from .. import db
from ..container_paths import AGENT_WORKSPACE_DIR_NAME
from ..db_models import SandboxPortPoolRow, SessionRow


CURRENT_WORKSPACE_VERSION = 1
_LOCAL_USER_HOME_SAFE_RE = re.compile(r"[^A-Za-z0-9_.-]+")
logger = logging.getLogger(__name__)


def _local_user_home_name(user_id: str) -> str:
    return _LOCAL_USER_HOME_SAFE_RE.sub("-", user_id).strip("/.") or "anon"


@dataclass(frozen=True, slots=True)
class SessionConfig:
    model: str | None = None
    enable_thinking: bool | None = None


class LegacySessionLayoutError(RuntimeError):
    """Raised when a session still uses the pre-workspace/.blade layout."""

    def __init__(self, session_id: str) -> None:
        super().__init__(f"Session '{session_id}' uses a legacy layout and cannot be opened")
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
        # user_id → 用户文件目录的 host 路径（由 engine 注册，server 端路径解析使用）
        self._user_home_paths: dict[str, Path] = {}
        # session_id → daemon workspace 路径覆盖（字符串，可能是远程机器路径）
        self._session_workspace_overrides: dict[str, str] = {}
        # LRU cache: session_id → (JsonlHistoryStore, file_size_at_load)
        self._history_cache: OrderedDict[str, tuple[JsonlHistoryStore, int]] = OrderedDict()
        self._history_cache_max = 32

    @property
    def workspace(self) -> Path:
        return self._workspace

    @property
    def index(self) -> SessionIndex:
        return self._index

    @property
    def mode_manager(self) -> ModeManager:
        return self._mode_manager

    def set_default_model(self, model: str) -> None:
        """Update the model used by sessions created without an explicit choice."""
        self._default_model = model

    def register_user_home(self, user_id: str, path: Path) -> None:
        """注册用户文件目录的 host 路径，供 server 端路径解析使用。"""
        self._user_home_paths[user_id] = path.resolve()

    def user_home_for_session(self, session_id: str) -> Path | None:
        """查询会话对应的用户文件目录。"""
        session = self._index.get(session_id) if session_id else None
        if session is None or not session.user_id:
            return None
        return self._user_home_paths.get(session.user_id)

    def session_root(self, session_id: str) -> Path:
        return self._workspace / session_id

    def user_workspace(self, session_id: str) -> Path:
        return self.session_root(session_id) / "workspace"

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
        root = self.local_user_home(user_id)
        if not root.exists():
            return False
        import shutil
        shutil.rmtree(root)
        return True

    def register_session_workspace_override(self, session_id: str, workspace_path: str) -> None:
        """为 daemon session 注册 workspace 覆盖（远程机器的路径字符串）。"""
        self._session_workspace_overrides[session_id] = workspace_path

    def sandbox_workspace_for_session(self, session_id: str) -> Path:
        """返回 sandbox / file API 实际使用的 workspace root。

        仅持久会话且用户文件目录已注册时，workspace 在 user_home/智能助手工作空间/{session_id} 下，
        让文件在 blade-os 文件管理器中可见。临时会话始终 fallback 到本地 workspace 目录。
        """
        # daemon session 覆盖：返回远程机器的路径（Path 对象仅用于类型兼容，不做本地解析）
        override = self._session_workspace_overrides.get(session_id)
        if override is not None:
            return Path(override)
        session = self._index.get(session_id) if session_id else None
        if session is not None and session.user_id:
            user_home = self._user_home_paths.get(session.user_id)
            if user_home is not None:
                path = user_home / AGENT_WORKSPACE_DIR_NAME / session_id
                path.mkdir(parents=True, exist_ok=True)
                return path
            path = self.local_user_home(session.user_id) / AGENT_WORKSPACE_DIR_NAME / session_id
            path.mkdir(parents=True, exist_ok=True)
            return path
        return self.user_workspace(session_id)

    def agent_meta_dir(self, session_id: str) -> Path:
        return self.user_workspace(session_id) / ".agent"

    def blade_meta_dir(self, session_id: str) -> Path:
        return self.session_root(session_id) / ".blade"

    def skill_root(self, session_id: str) -> Path:
        # Session skills live in the same workspace visible inside the shared container.
        return self.sandbox_workspace_for_session(session_id) / ".agents" / "skills"

    def sandbox_skill_root(self, session_id: str) -> Path:
        """容器内 session 工作目录 .agents/skills 对应的 host 路径。

        持久 session 时返回 user 级共享 workspace 的 .agents/skills（与
        sandbox_workspace_for_session 一致）；临时 session 时与 skill_root 相同。
        """
        return self.sandbox_workspace_for_session(session_id) / ".agents" / "skills"

    def artifacts_dir(self, session_id: str) -> Path:
        return self.agent_meta_dir(session_id) / "artifacts"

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
        try:
            current_size = session_file.stat().st_size
        except FileNotFoundError:
            current_size = -1

        cached = self._history_cache.get(session_id)
        if cached is not None:
            store, cached_size = cached
            if cached_size == current_size:
                self._history_cache.move_to_end(session_id)
                return store

        store = JsonlHistoryStore(
            self.session_root(session_id),
            history_dir=self.history_dir(session_id),
        )
        try:
            loaded_size = session_file.stat().st_size
        except FileNotFoundError:
            loaded_size = -1
        self._history_cache[session_id] = (store, loaded_size)
        self._history_cache.move_to_end(session_id)
        while len(self._history_cache) > self._history_cache_max:
            self._history_cache.popitem(last=False)
        return store

    def invalidate_history_cache(self, session_id: str) -> None:
        self._history_cache.pop(session_id, None)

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
        biz_role_id: str | None = None,
        template_id: str | None = None,
        primary_skill_id: str | None = None,
        memory_enabled: bool = True,
        is_headless: bool = False,
        session_env: dict[str, str] | None = None,
        compaction_ratio: float | None = None,
        disable_tools: tuple[str, ...] | list[str] | None = None,
    ) -> tuple[SessionInfo, JsonlHistoryStore]:
        self.heal_session_layout(session_id)
        info = self._index.create(
            session_id,
            intent,
            user_id=user_id,
            solution_id=solution_id,
            biz_role_id=biz_role_id,
            template_id=template_id,
            model=model or self._default_model or None,
            primary_skill_id=primary_skill_id,
            memory_enabled=memory_enabled,
            is_persistent=True,
            is_headless=is_headless,
            session_env=session_env,
            compaction_ratio=compaction_ratio,
            disable_tools=disable_tools,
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
        return self._read_sandbox_ports(session_id, user_block=True)

    def read_user_sandbox_ports(self, session_id: str) -> list[dict[str, int]]:
        """读取用户端口块，供 per-user 容器在创建时一次性 publish。"""
        return self._read_sandbox_ports(session_id, user_block=True)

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

    def _read_sandbox_ports(
        self, session_id: str, *, user_block: bool
    ) -> list[dict[str, int]]:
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
                condition = (
                    SandboxPortPoolRow.user_id == user_id
                    if user_block
                    else SandboxPortPoolRow.lease_session_id == session_id
                )
                rows = s.execute(
                    sa.select(SandboxPortPoolRow.host_port)
                    .where(SandboxPortPoolRow.host_id == db.get_host_id(), condition)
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
                str(model)
                if model not in (None, "")
                else (self._default_model or None)
            ),
            enable_thinking=(
                bool(enable_thinking)
                if isinstance(enable_thinking, bool)
                else None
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

    def update_intent(self, session_id: str, intent: str) -> None:
        self._index.update_intent(session_id, intent)

    def update_model(self, session_id: str, model: str) -> None:
        self._index.update_model(session_id, model)

    def update_session_env(self, session_id: str, session_env: dict[str, str]) -> SessionInfo | None:
        return self._index.update_session_env(session_id, session_env)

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

    def delete_session(self, session_id: str) -> bool:
        self.invalidate_history_cache(session_id)
        session = self._index.get(session_id)
        persistent_workspace = self._persistent_workspace_path(session_id, session)
        deleted = self._index.delete(session_id)
        session_root = self.session_root(session_id)
        self._remove_path_best_effort(session_root, label="session 工作区")
        if persistent_workspace is not None:
            self._remove_path_best_effort(persistent_workspace, label="persistent 工作区")
            self._remove_empty_dir(persistent_workspace.parent)
        return deleted
