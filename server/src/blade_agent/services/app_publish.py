"""Published app service for Vibe Coding V2."""

from __future__ import annotations

import fnmatch
import asyncio
import hashlib
import io
import logging
import re
import shutil
import time
import uuid
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

from blade_agent.host.deploy import DeployAppSpec, DeployManager, DeployRecord
from blade_agent.host.deploy.manager import DeployError

from .blade_os_client import BladeOsClient

logger = logging.getLogger(__name__)

MANIFEST_FILE = "blade-app.yaml"
DEFAULT_ICON = "🧩"
FORCED_EXCLUDE_PATTERNS = (
    ".git",
    ".git/**",
    "__pycache__",
    "__pycache__/**",
    "*.pyc",
    "*.log",
    ".DS_Store",
    ".home",
    ".home/**",
    ".code_templates",
    ".code_templates/**",
)
# 只给 _build_blade_os_archive() 用,不能塞进上面共享的 FORCED_EXCLUDE_PATTERNS——
# 老版 blade deploy CLI 的 snapshot_workspace() 也复用那个常量,它是把沙盒里已经
# 装好依赖的目录直接 bind mount 进容器复用,必须保留 node_modules/.venv。但
# blade-os 这条新链路收到归档后走的是全新 docker build(Dockerfile 自己重新
# npm install/pip install),沙盒本地的依赖目录带上去纯粹是浪费——实测一个前端
# node_modules 就能把归档撑到 180MB+,上传/解压/物化全变慢,是部署经常卡住
# 半天不动的真实原因。
BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS = (
    "node_modules",
    "node_modules/**",
    "*/node_modules",
    "*/node_modules/**",
    ".venv",
    ".venv/**",
    "*/.venv",
    "*/.venv/**",
)
MANIFEST_DISCOVERY_PRUNE_DIRS = frozenset({
    ".git",
    "__pycache__",
    "node_modules",
    ".venv",
    "venv",
    ".code_templates",
    ".home",
    "dist",
    "build",
    ".next",
    ".nuxt",
})
_OS_APP_ID_RE = re.compile(r"^[a-z][a-z0-9-]{1,63}$")
_OS_APP_SAFE_RE = re.compile(r"[^a-z0-9-]+")


def _normalize_volume_path(raw: str) -> str:
    path = raw.removeprefix("./")
    return path


class PublishError(ValueError):
    """Business error that should be returned to users as a readable message."""


SUPPORTED_MANIFEST_VERSIONS = {1}


@dataclass(frozen=True, slots=True)
class AppManifest:
    name: str
    start: str
    port: int
    icon: str = DEFAULT_ICON
    open_in: str = "newTab"
    include: tuple[str, ...] = ()
    exclude: tuple[str, ...] = ()
    version: int = 1
    volumes: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class PublishResult:
    session_id: str
    app_name: str
    url: str
    host_port: int
    status: str
    os_registered: bool
    is_redeploy: bool = False
    os_reason: str = "未配置"


@dataclass(frozen=True, slots=True)
class BladeOsDeployResult:
    """deploy skill 打包上传给 blade-os 之后的即时响应(blade-os 侧仍在异步上线)。"""

    id: str
    name: str
    status: str
    service_url: str | None = None
    # 落在项目 deploy/ 目录下的归档副本，项目内相对路径（如 "deploy/my-app-a1b2c3.zip"）。
    # 出现在"项目文件"面板里，可以自己下载去手动部署；项目本身被删除时随之一起删除，
    # 不需要单独清理。写入失败时为 None，不影响本次部署本身。
    archive_path: str | None = None


def generate_os_app_id(session_id: str, app_name: str = "") -> str:
    raw = f"{session_id.strip()}-{app_name.strip()}" if app_name.strip() else session_id.strip()
    normalized = _OS_APP_SAFE_RE.sub("-", raw.lower()).strip("-")
    max_plain_base_len = 64 - len("blade-app-")
    changed = (
        normalized != raw.lower()
        or not normalized[:1].isalpha()
        or len(normalized) > max_plain_base_len
    )
    short_hash = hashlib.sha1(raw.encode("utf-8")).hexdigest()[:6]
    if changed:
        suffix = f"-{short_hash}"
    else:
        suffix = ""
    max_base_len = 64 - len("blade-app-") - len(suffix)
    base = (normalized or "app")[:max_base_len].strip("-") or "app"
    os_app_id = f"blade-app-{base}{suffix}"
    if not _OS_APP_ID_RE.fullmatch(os_app_id):
        fallback_base = f"app-{short_hash}"
        os_app_id = f"blade-app-{fallback_base}"
    return os_app_id[:64]


def _as_non_empty_str(data: dict[str, Any], key: str, label: str) -> str:
    value = data.get(key)
    if not isinstance(value, str) or not value.strip():
        raise PublishError(f"清单缺少必填字段：{label}")
    return value.strip()


def _as_str_tuple(data: dict[str, Any], key: str) -> tuple[str, ...]:
    value = data.get(key)
    if value is None:
        return ()
    if not isinstance(value, list) or any(not isinstance(item, str) or not item.strip() for item in value):
        raise PublishError(f"清单字段 {key} 必须是字符串列表")
    return tuple(item.strip() for item in value)


def _manifest_candidates(workspace: Path) -> list[Path]:
    root_manifest = workspace / MANIFEST_FILE
    if root_manifest.is_file():
        return [root_manifest]
    candidates: list[Path] = []
    try:
        for root, dirs, files in workspace.walk():
            dirs[:] = [
                dirname
                for dirname in dirs
                if not dirname.startswith(".") and dirname not in MANIFEST_DISCOVERY_PRUNE_DIRS
            ]
            if MANIFEST_FILE not in files:
                continue
            path = root / MANIFEST_FILE
            relative = path.relative_to(workspace).as_posix()
            if _matches_any(relative, FORCED_EXCLUDE_PATTERNS):
                continue
            if path.is_file():
                candidates.append(path)
    except (OSError, PermissionError):
        return []
    return sorted(candidates)


def _scoped_manifest_candidates(workspace: Path, working_dir: str | None) -> list[Path]:
    if not working_dir:
        return []
    raw = Path(working_dir)
    if raw.is_absolute():
        raise PublishError("工作目录必须是 workspace 内的相对路径")
    scope = (workspace / raw).resolve()
    workspace_resolved = workspace.resolve()
    try:
        scope.relative_to(workspace_resolved)
    except ValueError as exc:
        raise PublishError("工作目录必须位于 workspace 内") from exc
    if not scope.exists():
        return []

    candidates: list[Path] = []
    current = scope if scope.is_dir() else scope.parent
    while True:
        manifest_path = current / MANIFEST_FILE
        if manifest_path.is_file():
            candidates.append(manifest_path)
            break
        if current == workspace_resolved:
            break
        current = current.parent
    return candidates


def load_manifest_with_source(
    workspace: Path,
    working_dir: str | None = None,
) -> tuple[AppManifest, Path]:
    candidates = _scoped_manifest_candidates(workspace, working_dir) or _manifest_candidates(workspace)
    if not candidates:
        raise PublishError(f"未找到发布清单：{MANIFEST_FILE}")
    if len(candidates) > 1:
        relative_paths = ", ".join(path.relative_to(workspace).as_posix() for path in candidates[:5])
        raise PublishError(f"找到多个发布清单，请只保留一个：{relative_paths}")

    path = candidates[0]
    if not path.is_file():
        raise PublishError(f"未找到发布清单：{MANIFEST_FILE}")
    try:
        loaded = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    except yaml.YAMLError as exc:
        raise PublishError(f"发布清单格式错误：{exc}") from exc
    if not isinstance(loaded, dict):
        raise PublishError("发布清单必须是 YAML 对象")

    name = _as_non_empty_str(loaded, "name", "name")
    start = _as_non_empty_str(loaded, "start", "start")
    port_value = loaded.get("port")
    if not isinstance(port_value, int) or isinstance(port_value, bool) or port_value <= 0:
        raise PublishError("清单缺少必填字段：port")
    icon = loaded.get("icon", DEFAULT_ICON)
    if not isinstance(icon, str) or not icon.strip():
        icon = DEFAULT_ICON
    open_in = loaded.get("open_in", "newTab")
    if open_in not in {"newTab", "sameTab", "window"}:
        raise PublishError("清单字段 open_in 必须是 newTab、sameTab 或 window")
    version_value = loaded.get("version", 1)
    if not isinstance(version_value, int) or isinstance(version_value, bool):
        raise PublishError("清单字段 version 必须是整数")
    if version_value not in SUPPORTED_MANIFEST_VERSIONS:
        raise PublishError(f"不支持的清单版本：{version_value}（支持：{sorted(SUPPORTED_MANIFEST_VERSIONS)}）")
    volumes = _as_str_tuple(loaded, "volumes")
    for vol in volumes:
        if vol.startswith("/"):
            raise PublishError(f"volumes 必须是相对路径：{vol}")
        normalized = _normalize_volume_path(vol)
        if not normalized or normalized == "." or ".." in normalized.split("/"):
            raise PublishError(f"volumes 路径无效：{vol}")
    return AppManifest(
        name=name,
        start=start,
        port=port_value,
        icon=icon.strip(),
        open_in=open_in,
        include=_as_str_tuple(loaded, "include"),
        exclude=_as_str_tuple(loaded, "exclude"),
        version=version_value,
        volumes=volumes,
    ), path.parent


def load_manifest(workspace: Path) -> AppManifest:
    manifest, _source = load_manifest_with_source(workspace)
    return manifest


def _matches_any(relative: str, patterns: tuple[str, ...]) -> bool:
    return any(fnmatch.fnmatch(relative, pattern) for pattern in patterns)


def _should_copy(relative: str, manifest: AppManifest) -> bool:
    if _matches_any(relative, FORCED_EXCLUDE_PATTERNS):
        return False
    if manifest.exclude and _matches_any(relative, manifest.exclude):
        return False
    return not manifest.include or _matches_any(relative, manifest.include)


def _could_contain_included_file(relative: str, manifest: AppManifest) -> bool:
    prefix = f"{relative.rstrip('/')}/"
    return any(pattern.startswith(prefix) for pattern in manifest.include)


def _new_release_version() -> str:
    return f"{time.time_ns()}-{uuid.uuid4().hex[:8]}"


def _safe_app_key(app_name: str) -> str:
    safe = _OS_APP_SAFE_RE.sub("-", app_name.lower()).strip("-") or "app"
    suffix = hashlib.sha1(app_name.encode("utf-8")).hexdigest()[:6]
    return f"{safe[:50]}-{suffix}"


def snapshot_workspace(source: Path, release_root: Path, session_id: str, manifest: AppManifest) -> Path:
    if not source.is_dir():
        raise PublishError("会话工作区不存在，无法发布")
    session_release_root = release_root / session_id / _safe_app_key(manifest.name)
    version = _new_release_version()
    target = session_release_root / version
    tmp_target = session_release_root / f".{version}.tmp"
    if tmp_target.exists():
        shutil.rmtree(tmp_target)
    tmp_target.mkdir(parents=True, exist_ok=True)

    def ignore(directory: str, names: list[str]) -> set[str]:
        base = Path(directory).relative_to(source)
        ignored: set[str] = set()
        for name in names:
            relative = (base / name).as_posix() if base.as_posix() != "." else name
            path = source / relative
            if _matches_any(relative, FORCED_EXCLUDE_PATTERNS):
                ignored.add(name)
                continue
            if path.is_dir() and manifest.include and _could_contain_included_file(relative, manifest):
                continue
            if not _should_copy(relative, manifest):
                ignored.add(name)
        return ignored

    try:
        shutil.copytree(source, tmp_target, dirs_exist_ok=True, ignore=ignore, symlinks=True)
    except Exception:
        shutil.rmtree(tmp_target, ignore_errors=True)
        raise

    if target.exists():
        shutil.rmtree(target)
    tmp_target.replace(target)
    return target


def _meta_yaml_with_identity(meta_path: Path, managed_service_name: str) -> str:
    """在 ``deploy/meta.yaml`` 的内容里补一个 ``managed_service_name`` 字段。

    这样打包出来的这份归档——不管是脚本自动上传的，还是用户后来把这份 zip 下载下来
    又手动传去 blade-os 一次——都带着同一个身份标识，blade-os 能把两次上传识别成
    同一条服务记录（幂等：运行中就不重复部署，error 就重新上线），不会变成两份独立
    部署，也不需要用户记住任何内部 ID。只在打包这一刻内存里注入，不会改动项目里
    `deploy/meta.yaml` 这份源文件本身。
    """
    try:
        data = yaml.safe_load(meta_path.read_text(encoding="utf-8")) or {}
    except yaml.YAMLError:
        data = {}
    if not isinstance(data, dict):
        data = {}
    data["managed_service_name"] = managed_service_name
    return yaml.safe_dump(data, allow_unicode=True, sort_keys=False)


def _build_blade_os_archive(source_dir: Path, *, managed_service_name: str) -> bytes:
    """把 ``deploy/`` + 项目源码打成 zip 交给 blade-os。

    顶层包一层 wrapper 目录——blade-os 的 ``_unzip()`` 靠"唯一顶层目录"识别并剥掉
    打包时的包裹层，不包这一层的话 ``deploy/meta.yaml`` 会被误判成顶层内容而剥漏。
    复用发布用的 ``FORCED_EXCLUDE_PATTERNS``：不需要 .git、__pycache__、日志、
    HOME 缓存这些跟部署无关的东西；另外排掉 ``node_modules``/``.venv`` 这类沙盒
    本地依赖目录(``BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS``，理由见该常量注释)。
    ``deploy/meta.yaml`` 单独处理，注入身份标识。
    """
    meta_relative = "deploy/meta.yaml"
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for path in sorted(source_dir.rglob("*")):
            if path.is_dir():
                continue
            relative = path.relative_to(source_dir).as_posix()
            if _matches_any(relative, FORCED_EXCLUDE_PATTERNS) or _matches_any(
                relative, BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS
            ):
                continue
            if relative == meta_relative:
                zf.writestr(f"app/{relative}", _meta_yaml_with_identity(path, managed_service_name))
                continue
            zf.write(path, f"app/{relative}")
    return buf.getvalue()


def cleanup_release_versions(session_release_root: Path, keep_dir: Path) -> None:
    if not session_release_root.is_dir():
        return
    keep_resolved = keep_dir.resolve()
    for child in session_release_root.iterdir():
        if child.name.startswith("."):
            shutil.rmtree(child, ignore_errors=True)
            continue
        if child.resolve() == keep_resolved:
            continue
        if child.is_dir():
            shutil.rmtree(child)


class PublishService:
    def __init__(
        self,
        *,
        engine: Any,
        deploy_manager: DeployManager,
        blade_os_client: BladeOsClient | None = None,
        public_host: str = "{HOST}",
        reconcile_grace_seconds: float = 300.0,
    ) -> None:
        self._engine = engine
        self._deploy_manager = deploy_manager
        self._blade_os_client = blade_os_client or BladeOsClient()
        self._public_host = public_host
        self._sync_lock = asyncio.Lock()
        self._reconcile_grace_seconds = reconcile_grace_seconds
        self._orphan_first_seen: dict[str, float] = {}
        self._reconcile_task: asyncio.Task[None] | None = None
        self._last_reconcile_at: float = 0.0
        self._reconcile_interval: float = 60.0
        self._deploy_cache: tuple[list[DeployRecord], float] = ([], 0.0)
        self._deploy_cache_ttl: float = 5.0
        self._deploy_cache_lock = asyncio.Lock()

    async def publish(
        self,
        *,
        session_id: str,
        user_id: str,
        username: str | None = None,
        app_dir: str | None = None,
        working_dir: str | None = None,
    ) -> PublishResult:
        async with self._sync_lock:
            self._require_owned_session(session_id, user_id)
            if app_dir:
                source_dir = self._resolve_app_dir(session_id, user_id, app_dir)
                manifest, source = load_manifest_with_source(source_dir)
            else:
                workspace = self._engine.session_manager.sandbox_workspace_for_session(session_id)
                manifest, source = load_manifest_with_source(workspace, working_dir=working_dir)
            release_root = self._engine.session_manager.workspace / ".v2_app_release"
            release_dir = await asyncio.to_thread(
                snapshot_workspace, source, release_root, session_id, manifest,
            )
            os_app_id = generate_os_app_id(session_id, manifest.name)
            deploy_spec = DeployAppSpec(
                name=manifest.name,
                start=manifest.start,
                port=manifest.port,
                icon=manifest.icon,
                open_in=manifest.open_in,
                volumes=manifest.volumes,
            )
            configured = self._blade_os_client.is_configured()
            try:
                record = await self._deploy_manager.deploy(
                    session_id=session_id,
                    user_id=user_id,
                    manifest=deploy_spec,
                    release_dir=release_dir,
                    os_app_id=os_app_id if configured else "",
                    username=username or "",
                )
            except DeployError as exc:
                await asyncio.to_thread(shutil.rmtree, release_dir, True)
                raise PublishError(f"发布容器启动失败：{exc}") from exc
            except Exception as exc:
                await asyncio.to_thread(shutil.rmtree, release_dir, True)
                raise PublishError(f"发布容器启动失败：{exc}") from exc
            try:
                await asyncio.to_thread(
                    cleanup_release_versions,
                    release_root / session_id / _safe_app_key(manifest.name), release_dir,
                )
            except Exception:
                logger.warning("failed to cleanup old app release versions: session=%s", session_id, exc_info=True)
            visible = await self._deploy_manager.get_deploy(session_id, app_name=manifest.name)
            if visible is None:
                logger.warning("published app container is not visible after deploy: session=%s", session_id)
            self._invalidate_deploy_cache()
            if not configured:
                return self._publish_result(record, registered=False, reason="未配置")

            install_result = await self._blade_os_client.install(
                os_app_id=os_app_id,
                title=record.name,
                icon=record.icon,
                external_url=self._url(record.host_port),
                open_in=record.open_in,
                username=username,
            )
            if install_result.ok:
                return self._publish_result(record, registered=True, reason="")

            logger.warning(
                "Blade OS install failed; keeping app container without icon: session=%s reason=%s",
                session_id,
                install_result.reason,
            )
            return self._publish_result(record, registered=False, reason=install_result.reason or "不可达")

    async def unpublish(
        self,
        *,
        session_id: str,
        user_id: str,
        username: str | None = None,
        app_name: str | None = None,
    ) -> dict[str, bool | str]:
        async with self._sync_lock:
            record = await self._require_owned_deploy(session_id, user_id, app_name=app_name)
            os_app_id = record.os_app_id
            await self._deploy_manager.undeploy(session_id, app_name=app_name)
            self._invalidate_deploy_cache()
            os_registered = False
            if os_app_id and self._blade_os_client.is_configured():
                delete_result = await self._blade_os_client.delete(os_app_id, username=username)
                os_registered = not delete_result.ok
            return {"ok": True, "os_app_id": os_app_id or "", "os_registered": os_registered}

    # ------------------------------------------------------------------
    # 软件工厂 → blade-os 的 compose 部署(deploy skill 打包上传这条新路径)。
    # 沙盒容器里从不持有 BLADE_OS_SERVICE_TOKEN，这里是唯一持有它、代为转发的地方。
    # ------------------------------------------------------------------

    async def deploy_to_blade_os(
        self,
        *,
        session_id: str,
        user_id: str,
        app_name: str,
        app_dir: str | None = None,
        working_dir: str | None = None,
        title: str | None = None,
        username: str | None = None,
    ) -> BladeOsDeployResult:
        self._require_owned_session(session_id, user_id)
        if not self._blade_os_client.is_configured():
            raise PublishError("blade-os 未配置，无法部署")
        source_dir = self._resolve_deploy_source_dir(
            session_id, user_id, app_dir=app_dir, working_dir=working_dir,
        )
        name = self._blade_os_deploy_name(session_id, app_name)
        archive = await asyncio.to_thread(_build_blade_os_archive, source_dir, managed_service_name=name)
        archive_rel_path = await self._persist_deploy_archive(source_dir, app_name, archive)
        result = await self._blade_os_client.upload_deployment(
            archive=archive, name=name, title=title or app_name, username=username,
        )
        if not result.ok:
            raise PublishError(f"部署到 Blade OS 失败：{result.reason}")
        data = result.data if isinstance(result.data, dict) else {}
        return BladeOsDeployResult(
            id=str(data.get("id", "")),
            name=name,
            status=str(data.get("status", "")),
            service_url=data.get("service_url"),
            archive_path=archive_rel_path,
        )

    async def _persist_deploy_archive(self, source_dir: Path, app_name: str, archive: bytes) -> str | None:
        """把打好的归档也落一份在项目自己的 deploy/ 目录下，方便用户在"项目文件"里
        直接看到、下载、自己动手部署；只是给人看的副本，上传给 blade-os 走的是内存里的
        同一份 bytes，这里写失败不影响部署本身。"""
        rel_path = f"deploy/{_safe_app_key(app_name)}.zip"
        try:
            await asyncio.to_thread((source_dir / rel_path).write_bytes, archive)
        except Exception:
            logger.warning(
                "failed to persist blade-os deploy archive copy: dir=%s app=%s",
                source_dir, app_name, exc_info=True,
            )
            return None
        return rel_path

    async def get_blade_os_deploy(self, *, session_id: str, user_id: str, app_name: str) -> dict[str, Any]:
        self._require_owned_session(session_id, user_id)
        return await self._find_blade_os_deploy_or_error(session_id, app_name)

    async def get_blade_os_deploy_logs(
        self, *, session_id: str, user_id: str, app_name: str, tail: int = 200,
    ) -> dict[str, Any]:
        self._require_owned_session(session_id, user_id)
        row = await self._find_blade_os_deploy_or_error(session_id, app_name)
        result = await self._blade_os_client.get_deployment_logs(row["id"], tail=max(1, min(tail, 10000)))
        if not result.ok:
            raise PublishError(f"获取日志失败：{result.reason}")
        return result.data if isinstance(result.data, dict) else {}

    async def blade_os_deploy_action(
        self, *, session_id: str, user_id: str, app_name: str, action: str,
    ) -> dict[str, Any]:
        self._require_owned_session(session_id, user_id)
        row = await self._find_blade_os_deploy_or_error(session_id, app_name)
        method = {
            "stop": self._blade_os_client.stop_deployment,
            "start": self._blade_os_client.start_deployment,
            "retry": self._blade_os_client.retry_deployment,
            "delete": self._blade_os_client.delete_deployment,
        }[action]
        result = await method(row["id"])
        if not result.ok:
            raise PublishError(f"{action} 失败：{result.reason}")
        return result.data if isinstance(result.data, dict) else {"ok": True}

    def _blade_os_deploy_name(self, session_id: str, app_name: str) -> str:
        # ComposeDriver.validate_spec 要求 solution_id 形如 "org/name"(必须带 "/"),
        # 复用现成的 os_app_id 命名规则(已经处理了字符净化/长度截断),前面加 "app/" 满足这个格式。
        return f"app/{generate_os_app_id(session_id, app_name)}"

    async def _find_blade_os_deploy_or_error(self, session_id: str, app_name: str) -> dict[str, Any]:
        name = self._blade_os_deploy_name(session_id, app_name)
        result = await self._blade_os_client.find_deployment(name)
        if not result.ok:
            raise PublishError("应用尚未部署到 Blade OS")
        return result.data if isinstance(result.data, dict) else {}

    async def list_apps(
        self,
        *,
        user_id: str,
        session_ids: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        self.trigger_reconcile()
        records = await self._list_deploys_cached()
        records = [r for r in records if r.user_id == user_id]
        if session_ids is not None:
            records = [r for r in records if r.session_id in session_ids]
        return [self._record_to_dict(record) for record in records]

    async def _list_deploys_cached(self) -> list[DeployRecord]:
        cached, expires = self._deploy_cache
        now = time.monotonic()
        if now < expires:
            return list(cached)
        async with self._deploy_cache_lock:
            cached, expires = self._deploy_cache
            now = time.monotonic()
            if now < expires:
                return list(cached)
            records = await self._deploy_manager.list_deploys()
            self._deploy_cache = (records, now + self._deploy_cache_ttl)
            return list(records)

    def _invalidate_deploy_cache(self) -> None:
        self._deploy_cache = ([], 0.0)

    async def get_app(self, *, session_id: str, user_id: str, app_name: str | None = None) -> dict[str, Any]:
        record = await self._require_owned_deploy(session_id, user_id, app_name=app_name)
        return self._record_to_dict(record)

    async def get_logs(
        self, *, session_id: str, user_id: str, app_name: str | None = None, tail: int = 100,
    ) -> dict[str, Any]:
        await self._require_owned_deploy(session_id, user_id, app_name=app_name)
        tail = max(1, min(tail, 10000))
        logs = await self._deploy_manager.get_logs(session_id, app_name=app_name, tail=tail)
        if logs is None:
            raise PublishError("应用尚未发布")
        return {
            "session_id": logs.session_id,
            "name": logs.name,
            "status": logs.status,
            "tail": logs.tail,
            "lines": logs.lines,
        }

    async def reconcile(self) -> None:
        if not self._blade_os_client.is_configured():
            return
        async with self._sync_lock:
            alive = await self._deploy_manager.list_all_os_app_ids()
            registered = {
                app_id
                for app_id in await self._blade_os_client.list_blade_app_ids()
                if app_id.startswith("blade-app-")
            }

            # 重试注册：已部署但未在 blade-os 注册的应用
            unregistered = alive - registered
            if unregistered:
                all_records = await self._deploy_manager.list_deploys()
                for record in all_records:
                    if record.os_app_id not in unregistered:
                        continue
                    # 必须带 username:blade-os 据此把 app 归到属主名下。缺了它,
                    # service-token 安装会落成 owner 为空的全局 app,泄漏到**所有**
                    # 用户桌面。旧容器无 username label 时跳过补登记(等重新发布补齐),
                    # 绝不无归属地安装。
                    if not record.username:
                        logger.warning(
                            "reconcile: skip app %s without owner username; redeploy to register",
                            record.os_app_id,
                        )
                        continue
                    result = await self._blade_os_client.install(
                        os_app_id=record.os_app_id,
                        title=record.name,
                        icon=record.icon,
                        external_url=self._url(record.host_port),
                        open_in=record.open_in,
                        username=record.username,
                    )
                    if result.ok:
                        registered.add(record.os_app_id)
                        logger.info(
                            "reconcile: registered app %s to Blade OS",
                            record.os_app_id,
                        )

            # 清理孤儿：在 blade-os 注册但容器已不存在的应用
            now = time.time()
            orphan_ids = registered - alive
            for app_id in list(self._orphan_first_seen):
                if app_id not in orphan_ids:
                    self._orphan_first_seen.pop(app_id, None)
            for app_id in orphan_ids:
                first_seen = self._orphan_first_seen.setdefault(app_id, now)
                if now - first_seen < self._reconcile_grace_seconds:
                    continue
                result = await self._blade_os_client.delete(app_id)
                if result.ok:
                    self._orphan_first_seen.pop(app_id, None)

    def trigger_reconcile(self) -> None:
        if not self._blade_os_client.is_configured():
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        if self._reconcile_task is not None and not self._reconcile_task.done():
            return
        now = loop.time()
        if now - self._last_reconcile_at < self._reconcile_interval:
            return
        if self._sync_lock.locked():
            return
        self._last_reconcile_at = now
        self._reconcile_task = loop.create_task(self._reconcile_background())

    async def _reconcile_background(self) -> None:
        try:
            await self.reconcile()
        except Exception:
            logger.warning("background reconcile failed", exc_info=True)

    def _owned_workspace(self, session_id: str, user_id: str) -> Path:
        self._require_owned_session(session_id, user_id)
        return self._engine.session_manager.sandbox_workspace_for_session(session_id)

    def _resolve_app_dir(self, session_id: str, user_id: str, app_dir: str) -> Path:
        """Resolve a container-absolute app_dir (e.g. /root/my-app) to host path."""
        resolved = self._resolve_root_dir(session_id, user_id, app_dir)
        if not (resolved / MANIFEST_FILE).is_file():
            raise PublishError(f"app_dir 中未找到 {MANIFEST_FILE}：{app_dir}")
        return resolved

    def _resolve_root_dir(self, session_id: str, user_id: str, app_dir: str) -> Path:
        """跟 ``_resolve_app_dir`` 共享的路径解析部分,不要求 ``blade-app.yaml`` 存在——
        blade-os 部署这条路径认的是 ``deploy/`` 目录,不是旧的单容器清单。"""
        if not app_dir.startswith("/root/"):
            raise PublishError("app_dir 必须是 /root/ 下的绝对路径")
        rel_path = Path(app_dir[len("/root/"):])
        parts = list(rel_path.parts)
        if not parts or any(p in ("..", "") for p in parts):
            raise PublishError("app_dir 路径无效")
        user_home = self._engine.session_manager.user_home_for_session(session_id)
        if user_home is None:
            root_dir = self._engine.session_manager.sandbox_workspace_for_session(session_id) / ".root"
            if not root_dir.is_dir():
                raise PublishError("无法解析 app_dir：未注册用户目录且沙盒 .root 不存在")
            user_home = root_dir
        first_dir = user_home / parts[0]
        alias_dir = user_home / f"x{parts[0]}"
        root = first_dir if first_dir.exists() or not alias_dir.exists() else alias_dir
        resolved = root.joinpath(*parts[1:]).resolve() if len(parts) > 1 else root.resolve()
        if not resolved.is_relative_to(user_home.resolve()):
            raise PublishError("app_dir 路径越界")
        if not resolved.is_dir():
            raise PublishError(f"app_dir 目录不存在：{app_dir}")
        return resolved

    def _resolve_deploy_source_dir(
        self, session_id: str, user_id: str, *, app_dir: str | None, working_dir: str | None,
    ) -> Path:
        """给 blade-os 部署用:解析出要打包的目录,要求其中有 ``deploy/`` 子目录。"""
        if app_dir:
            source_dir = self._resolve_root_dir(session_id, user_id, app_dir)
        else:
            workspace = self._engine.session_manager.sandbox_workspace_for_session(session_id)
            source_dir = workspace
            if working_dir:
                raw = Path(working_dir)
                if raw.is_absolute():
                    raise PublishError("工作目录必须是 workspace 内的相对路径")
                candidate = (workspace / raw).resolve()
                try:
                    candidate.relative_to(workspace.resolve())
                except ValueError as exc:
                    raise PublishError("工作目录必须位于 workspace 内") from exc
                if not candidate.is_dir():
                    raise PublishError(f"工作目录不存在：{working_dir}")
                source_dir = candidate
        deploy_dir = source_dir / "deploy"
        if not (deploy_dir / "docker-compose.yaml").is_file() or not (deploy_dir / "meta.yaml").is_file():
            raise PublishError(
                "未找到 deploy/docker-compose.yaml 或 deploy/meta.yaml，请先用 deploy skill 生成部署清单",
            )
        return source_dir

    def _require_owned_session(self, session_id: str, user_id: str) -> None:
        session = self._engine.get_session(session_id)
        if session is None:
            raise PublishError("会话不存在")
        if session.user_id != user_id:
            raise PublishError("无权发布该会话")

    async def _require_owned_deploy(
        self, session_id: str, user_id: str, *, app_name: str | None = None,
    ) -> DeployRecord:
        record = await self._deploy_manager.get_deploy(session_id, app_name=app_name)
        if record is None:
            raise PublishError("应用尚未发布")
        if record.user_id != user_id:
            raise PublishError("无权管理该应用")
        return record

    def _url(self, host_port: int) -> str:
        return f"http://{self._public_host}:{host_port}"

    def _publish_result(
        self,
        record: DeployRecord,
        *,
        registered: bool,
        reason: str,
    ) -> PublishResult:
        return PublishResult(
            session_id=record.session_id,
            app_name=record.name,
            url=self._url(record.host_port),
            host_port=record.host_port,
            status=record.status,
            os_registered=registered,
            is_redeploy=record.is_redeploy,
            os_reason=reason,
        )

    def _record_to_dict(self, record: DeployRecord) -> dict[str, Any]:
        return {
            "session_id": record.session_id,
            "name": record.name,
            "url": self._url(record.host_port),
            "host_port": record.host_port,
            "app_port": record.app_port,
            "icon": record.icon,
            "open_in": record.open_in,
            "created_at": record.created_at,
            "status": record.status,
            "os_app_id": record.os_app_id,
            "os_registered": False,
        }
