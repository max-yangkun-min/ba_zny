"""Session manager wiring index and history storage."""

from __future__ import annotations

import os
import shutil
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .context import ContextBuilder
from .history import JsonlHistoryStore
from .index import SessionIndex, SessionInfo
from .modes import ModeManager


CURRENT_WORKSPACE_VERSION = 1
AGENT_WORKSPACE_DIR_NAME = "智能助手工作空间"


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

    @property
    def workspace(self) -> Path:
        return self._workspace

    @property
    def index(self) -> SessionIndex:
        return self._index

    @property
    def mode_manager(self) -> ModeManager:
        return self._mode_manager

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

    def persistent_user_workspace(self, user_id: str) -> Path:
        """持久会话共享的 user 级 workspace —— 模拟"我的电脑"统一文件存储。

        与 session 维度的 user_workspace() 互不重叠：路径前缀 persistent-* 不会
        与 session_id（uuid 形式）冲突。

        转换 user_id 为安全字符的规则必须与 _build_user_home_volume_name /
        _build_persistent_container_name 完全一致。否则两个不同的 user_id 经过
        Docker name 规则（只允许 [a-zA-Z0-9_.-]）转换后可能映射到同一个容器/卷名，
        但 workspace 目录因为转换规则更宽松而保持不同 —— 这样一个用户的"重置我的
        电脑"会清掉另一个用户共享的容器/卷，但他自己的 workspace 文件却还在，
        造成状态错乱。
        """
        from ..sandbox._docker_persistent import _sanitize_container_name_part

        sanitized = _sanitize_container_name_part(user_id, "anon")
        return self._workspace / f"persistent-{sanitized}" / "workspace"

    def purge_persistent_user_workspace(self, user_id: str) -> bool:
        """删除该用户的持久 workspace 目录。供"重置我的电脑"调用。

        返回 True 表示目录存在并被删；False 表示目录本来就不存在。
        删除失败抛 OSError，由调用方决定如何上报。
        """
        # persistent_user_workspace 返回 <root>/persistent-{sanitized}/workspace，
        # 这里要删的是上一层目录（含 .agent/ 等内部状态）。
        root = self.persistent_user_workspace(user_id).parent
        if not root.exists():
            return False
        import shutil
        shutil.rmtree(root)
        return True

    def sandbox_workspace_for_session(self, session_id: str) -> Path:
        """返回 sandbox / file API 实际使用的 workspace root。

        仅持久会话且用户文件目录已注册时，workspace 在 user_home/智能助手工作空间/{session_id} 下，
        让文件在 blade-os 文件管理器中可见。临时会话始终 fallback 到本地 workspace 目录。
        """
        session = self._index.get(session_id) if session_id else None
        if session is not None and session.is_persistent and session.user_id:
            user_home = self._user_home_paths.get(session.user_id)
            if user_home is not None:
                path = user_home / AGENT_WORKSPACE_DIR_NAME / session_id
                path.mkdir(parents=True, exist_ok=True)
                return path
            path = self.persistent_user_workspace(session.user_id)
            path.mkdir(parents=True, exist_ok=True)
            return path
        return self.user_workspace(session_id)

    def agent_meta_dir(self, session_id: str) -> Path:
        return self.user_workspace(session_id) / ".agent"

    def blade_meta_dir(self, session_id: str) -> Path:
        return self.session_root(session_id) / ".blade"

    def skill_root(self, session_id: str) -> Path:
        return self.agent_meta_dir(session_id) / "skills"

    def sandbox_skill_root(self, session_id: str) -> Path:
        """容器内 /workspace/.agent/skills 对应的 host 路径。

        持久 session 时返回 user 级共享 workspace 的 .agent/skills（与
        sandbox_workspace_for_session 一致）；临时 session 时与 skill_root 相同。
        """
        return self.sandbox_workspace_for_session(session_id) / ".agent" / "skills"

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
        return JsonlHistoryStore(
            self.session_root(session_id),
            history_dir=self.history_dir(session_id),
        )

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
        solution_id: str | None = None,
        biz_role_id: str | None = None,
        template_id: str | None = None,
        primary_skill_id: str | None = None,
        memory_enabled: bool = True,
        is_persistent: bool = False,
        session_env: dict[str, str] | None = None,
        workspace_id: str | None = None,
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
            is_persistent=is_persistent,
            session_env=session_env,
            workspace_id=workspace_id,
            disable_tools=disable_tools,
        )
        history = self.history_store(session_id)
        history.create_header(
            session_id=session_id,
            model=model or self._default_model or None,
            intent=intent,
        )
        return info, history

    def _session_setup_snapshot_path(self, session_id: str) -> Path:
        return self.blade_meta_dir(session_id) / "session-setup.json"

    def _sandbox_ports_path(self, session_id: str) -> Path:
        return self.blade_meta_dir(session_id) / "sandbox-ports.json"

    def write_sandbox_ports(self, session_id: str, ports: list[dict[str, int]]) -> None:
        import json as _json

        normalized: list[dict[str, int]] = []
        for item in ports:
            normalized.append(
                {
                    "container_port": int(item["container_port"]),
                    "host_port": int(item["host_port"]),
                }
            )
        path = self._sandbox_ports_path(session_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(_json.dumps(normalized, ensure_ascii=False, indent=2), encoding="utf-8")

    def read_sandbox_ports(self, session_id: str) -> list[dict[str, int]]:
        import json as _json

        path = self._sandbox_ports_path(session_id)
        if not path.exists():
            return []
        try:
            loaded = _json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
        if not isinstance(loaded, list):
            return []
        ports: list[dict[str, int]] = []
        for item in loaded:
            if not isinstance(item, dict):
                continue
            host_port = item.get("host_port")
            container_port = item.get("container_port")
            if isinstance(host_port, int) and isinstance(container_port, int):
                ports.append({"host_port": host_port, "container_port": container_port})
        return ports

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

    def delete_session(self, session_id: str) -> bool:
        deleted = self._index.delete(session_id)
        session_root = self.session_root(session_id)
        if session_root.exists():
            shutil.rmtree(session_root)
        return deleted
