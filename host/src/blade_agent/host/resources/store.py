"""会话资源仓:三类资源是同一个 store 的三种目录(设计 §3.1、§3.3)。

布局(host 侧,``runtime_state_dir(session)`` 下,沙盒挂载为 ``/root/.blade/runtime/<sid>``):

    plugins/<name>/      workflows/<name>/      hooks/<name>/
      .resource.json   {"kind","name","digest","source":"account"|"manual"}
    skills/<plugin>/<skill>/        ← 插件 Skill 投影

插件发布先把 host-only 记录置为 staging，再 create-only 补齐缺失目标，最后原子置为 published。
账号级缓存 ``<user .blade>/registry-cache/<kind>/<name>/<digest>/``:同一 digest 只下载一次。
"""

from __future__ import annotations

import contextlib
import ctypes
import errno
import hashlib
import os
import json
import logging
import re
import shutil
import stat
import tempfile
import uuid
from dataclasses import dataclass
from pathlib import Path

from jsonschema import Draft202012Validator

from .fetch import PackageError, extract_package, read_manifest_bytes
from .limits import LIMITS
from ..session_skill_mutation import SessionSkillMutationCoordinator

logger = logging.getLogger(__name__)

KINDS = ("plugins", "workflows", "hooks")

# name/digest 直接来自 Hub 响应,要当不可信输入:只允许单段安全字符,
# 否则 cache_root/kind/name/digest 拼路径可被绝对路径或 .. 带出根目录。
_SAFE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")

# Linux linkat(2) flags. `os` does not export them on every platform, and the
# code path that uses them is only reachable where O_TMPFILE exists (Linux).
_AT_FDCWD = -100
_AT_SYMLINK_FOLLOW = 0x400
_AT_EMPTY_PATH = 0x1000


def _safe_segment(value: str, *, what: str) -> str:
    if not _SAFE_SEGMENT_RE.fullmatch(value) or ".." in value:
        raise PackageError(f"非法{what}: {value!r}")
    return value


def _safe_package_file_path(value: str) -> bool:
    parts = value.split("/")
    return bool(parts) and all(
        part not in {"", ".", ".."} and "\\" not in part and ":" not in part for part in parts
    )


def _keep_projected_skill_mcp(path: Path) -> bool:
    if not path.is_file():
        return False
    try:
        payload = read_manifest_bytes(path, LIMITS.mcp_manifest_bytes)
        data = json.loads(payload.decode("utf-8")) if payload is not None else None
    except (OSError, UnicodeDecodeError, ValueError, RecursionError):
        data = None
    return isinstance(data, dict) and not (
        data.get("type") == "streamable-http" and data.get("headers")
    )


@dataclass(frozen=True, slots=True)
class Installed:
    kind: str
    name: str
    digest: str
    source: str  # account | manual
    path: Path


@dataclass(frozen=True, slots=True)
class PluginStatus:
    name: str
    status: str
    reason: str | None = None


class ResourceStore:
    """``root`` 挂载进沙盒(包内容必须对沙盒可见);``meta_root`` 是 host 侧独立目录,
    **绝不挂载**——digest/source/属主/事务哨兵这些生命周期账本若放进可写树,
    沙盒里的项目代码就能伪造它们躲过卸载、或借恢复流程搬移目录(28 轮评审的最大教训)。"""

    @staticmethod
    def default_server_cache_root(root: Path) -> Path:
        return Path(tempfile.gettempdir()) / "blade-agent-registry-cache" / hashlib.sha256(
            str(root.resolve()).encode("utf-8")
        ).hexdigest()

    def __init__(
        self,
        root: Path,
        cache_root: Path,
        meta_root: Path | None = None,
        *,
        plugin_cache_root: Path | None = None,
    ) -> None:
        self.root = root
        self.cache_root = cache_root
        self.plugin_cache_root = plugin_cache_root or cache_root
        self._cache_mutations = SessionSkillMutationCoordinator()
        # Runtime callers pass a server-owned root. Direct embedders fall back
        # to the host temp area, never a sibling of a sandbox-visible tree.
        self.meta_root = (
            meta_root
            if meta_root is not None
            else Path(tempfile.gettempdir()) / "blade-agent-resource-meta" / hashlib.sha256(
                str(root.resolve()).encode("utf-8")
            ).hexdigest()
        )

    def _meta_path(self, kind: str, name: str) -> Path:
        return self.meta_root / kind / f"{name}.json"

    def _plugin_status_path(self, plugin: str) -> Path:
        # Keep availability reports separate from publication records: names may
        # themselves end in `.status`, so suffix-derived namespaces collide.
        return self.meta_root / "plugin-status" / f"{_safe_segment(plugin, what='插件名')}.json"

    def _plugin_ownership_path(self, plugin: str) -> Path:
        """Host-only ownership ledger for a projected plugin namespace."""
        return self.meta_root / "plugin-ownership" / f"{_safe_segment(plugin, what='插件名')}.json"

    # ------------------------------------------------------------ 查询

    @staticmethod
    def validate_resource_name(kind: str, name: str) -> str:
        """Validate an external resource name without constructing a store path."""
        if kind not in KINDS:
            raise PackageError(f"非法资源类型: {kind!r}")
        return _safe_segment(name, what="资源名")

    def dir(self, kind: str, name: str) -> Path:
        return self.root / kind / self.validate_resource_name(kind, name)

    def meta(self, kind: str, name: str) -> dict:
        """host 侧账本原文(空 dict = 无记录/损坏)。"""
        p = self._meta_path(kind, name)
        try:
            if p.is_file() and p.stat().st_size <= LIMITS.marker_bytes:
                data = json.loads(p.read_text("utf-8"))
                if isinstance(data, dict):
                    return data
        except (OSError, ValueError, RecursionError):
            pass
        return {}

    def plugin_statuses(self) -> list[PluginStatus]:
        base = self.meta_root / "plugin-status"
        if not base.is_dir():
            return []
        out = []
        for path in sorted(base.glob("*.json")):
            try:
                data = json.loads(path.read_text("utf-8"))
                if isinstance(data, dict) and isinstance(data.get("name"), str):
                    out.append(PluginStatus(data["name"], str(data.get("status") or "invalid"), data.get("reason")))
            except (OSError, ValueError, RecursionError):
                pass
        return out

    def _set_plugin_status(self, name: str, status: str, reason: str | None = None) -> bool:
        if not _SAFE_SEGMENT_RE.fullmatch(name) or ".." in name:
            return False
        path = self._plugin_status_path(name)
        payload = {"name": name, "status": status, "reason": reason}
        try:
            if path.is_file() and json.loads(path.read_text("utf-8")) == payload:
                return False
        except (OSError, ValueError, RecursionError):
            pass
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload, ensure_ascii=False), "utf-8")
        return True

    def set_plugin_status(self, name: str, status: str, reason: str | None = None) -> bool:
        return self._set_plugin_status(name, status, reason)

    def clear_plugin_status(self, name: str) -> bool:
        path = self._plugin_status_path(name)
        if not path.exists():
            return False
        path.unlink()
        return True

    def quarantine(self, kind: str, name: str) -> None:
        """内容被篡改:清账本 digest,下轮对账重装干净副本。"""
        self._meta_path(kind, name).unlink(missing_ok=True)

    # ------------------------------------------------------------ 缓存

    def _cache_dir(self, kind: str, name: str, digest: str) -> Path:
        if kind not in KINDS:
            raise PackageError(f"非法资源类型: {kind!r}")
        name = _safe_segment(name, what="资源名")
        digest = _safe_segment(digest, what="digest") if digest else "nodigest"
        cache_root = self.plugin_cache_root if kind == "plugins" else self.cache_root
        return cache_root / kind / name / digest

    def cached(self, kind: str, name: str, digest: str) -> Path | None:
        p = self._cache_dir(kind, name, digest)
        return p if p.is_dir() else None

    def cache_put(self, kind: str, name: str, digest: str, raw_zip: bytes) -> Path:
        if kind != "plugins":
            with self._cache_mutations.lock(self.cache_root):
                return self._cache_put_unlocked(kind, name, digest, raw_zip)
        return self._cache_put_unlocked(kind, name, digest, raw_zip)

    def _cache_put_unlocked(self, kind: str, name: str, digest: str, raw_zip: bytes) -> Path:
        final = self._cache_dir(kind, name, digest)
        if final.is_dir():
            return final
        tmp = final.parent / f".{final.name}.{uuid.uuid4().hex}.tmp"
        tmp.parent.mkdir(parents=True, exist_ok=True)
        extract_package(raw_zip, tmp)
        try:
            tmp.replace(final)
        except OSError:
            shutil.rmtree(tmp, ignore_errors=True)
            if not final.is_dir():
                raise
        if kind != "plugins":
            for old in final.parent.iterdir():
                if old.is_dir() and old != final and not old.name.startswith("."):
                    shutil.rmtree(old, ignore_errors=True)
        return final

    def cache_snapshot(self, kind: str, name: str, digest: str) -> Path | None:
        """Copy a shared non-plugin cache entry into this session's private metadata.

        The per-user cache retains only one digest.  Holding its lock while
        copying prevents another session from evicting a path between cache
        lookup and installation.
        """
        if kind == "plugins":
            return self.cached(kind, name, digest)
        with self._cache_mutations.lock(self.cache_root):
            package = self.cached(kind, name, digest)
            if package is None:
                return None
            target = self.meta_root / "cache-staging" / kind / name / uuid.uuid4().hex
            target.parent.mkdir(parents=True, exist_ok=True)
            try:
                shutil.copytree(package, target, symlinks=False)
                return target
            except BaseException:
                shutil.rmtree(target, ignore_errors=True)
                raise

    def cache_put_snapshot(self, kind: str, name: str, digest: str, raw_zip: bytes) -> Path:
        """Cache then take a private snapshot under one shared-cache lock."""
        if kind == "plugins":
            return self.cache_put(kind, name, digest, raw_zip)
        with self._cache_mutations.lock(self.cache_root):
            self._cache_put_unlocked(kind, name, digest, raw_zip)
            snapshot = self.cache_snapshot(kind, name, digest)
            assert snapshot is not None
            return snapshot

    @staticmethod
    def discard_cache_snapshot(path: Path) -> None:
        shutil.rmtree(path, ignore_errors=True)

    # ------------------------------------------------------------ 安装/卸载

    def _write_json_atomically(self, path: Path, payload: dict | list) -> None:
        """Publish a host-only record in one replace operation."""
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
        try:
            tmp.write_text(json.dumps(payload, ensure_ascii=False), "utf-8")
            tmp.replace(path)
        finally:
            tmp.unlink(missing_ok=True)

    def _plugin_record(self, name: str) -> dict | None:
        """Return a well-formed host publication record, never sandbox state."""
        name = self.validate_resource_name("plugins", name)
        data = self.meta("plugins", name)
        inventory = data.get("inventory")
        package_files = data.get("package_files")
        projection_files = data.get("projection_files")
        if (
            data.get("kind") != "plugins"
            or data.get("name") != name
            or data.get("source") not in {"account", "manual"}
            or not isinstance(data.get("digest"), str)
            or data.get("state") not in {"staging", "published"}
            or not isinstance(inventory, list)
            or not isinstance(package_files, list)
            or not isinstance(projection_files, list)
            or not all(
                isinstance(skill, str)
                and _SAFE_SEGMENT_RE.fullmatch(skill)
                and ".." not in skill
                for skill in inventory
            )
            or not all(isinstance(path, str) and _safe_package_file_path(path) for path in package_files)
            or not all(isinstance(path, str) and _safe_package_file_path(path) for path in projection_files)
        ):
            return None
        return data

    def _write_plugin_record(self, record: dict) -> None:
        self._write_json_atomically(self._meta_path("plugins", record["name"]), record)

    def _write_plugin_ownership(self, plugin: str, inventory: tuple[str, ...]) -> None:
        # This ledger intentionally survives ``uninstall``: the visible
        # projection is append-only and remains in the session sandbox, so its
        # namespace must stay excluded from daemon mirrors until the session is
        # deleted.  It is never mounted or writable by the agent.
        if not inventory:
            return
        self._write_json_atomically(
            self._plugin_ownership_path(plugin),
            {"kind": "plugin-projection", "name": plugin, "inventory": list(inventory)},
        )

    def _plugin_installed(self, record: dict) -> Installed:
        return Installed(
            "plugins", record["name"], record["digest"], record["source"],
            self.dir("plugins", record["name"]),
        )

    def _list_published_plugins(self) -> list[Installed]:
        base = self.meta_root / "plugins"
        if not base.is_dir():
            return []
        out: list[Installed] = []
        for path in sorted(base.glob("*.json")):
            name = path.name[:-len(".json")]
            if not _SAFE_SEGMENT_RE.fullmatch(name) or ".." in name:
                continue
            record = self._plugin_record(name)
            if record is not None and record["state"] == "published":
                out.append(self._plugin_installed(record))
        return out

    def plugin_preparation_count(self) -> int:
        """Count every durable plugin intent, including unpublished staging."""
        base = self.meta_root / "plugins"
        if not base.is_dir():
            return 0
        count = 0
        for path in base.glob("*.json"):
            name = path.name[:-len(".json")]
            if _SAFE_SEGMENT_RE.fullmatch(name) and ".." not in name and self._plugin_record(name) is not None:
                count += 1
        return count

    def list(self, kind: str) -> list[Installed]:
        if kind == "plugins":
            return self._list_published_plugins()
        base = self.root / kind
        if not base.is_dir():
            return []
        out: list[Installed] = []
        for p in sorted(base.iterdir()):
            if not p.is_dir() or p.name.startswith("."):
                continue
            if not _SAFE_SEGMENT_RE.fullmatch(p.name):
                continue
            marker = self._meta_path(kind, p.name)
            digest, source = "", "manual"
            if marker.is_file():
                try:
                    if marker.stat().st_size <= LIMITS.marker_bytes:
                        meta = json.loads(marker.read_text("utf-8"))
                        digest = str(meta.get("digest") or "")
                        source = str(meta.get("source") or "manual")
                except (OSError, ValueError, RecursionError):
                    pass
            out.append(Installed(kind, p.name, digest, source, p))
        return out

    def get(self, kind: str, name: str) -> Installed | None:
        if kind == "plugins":
            record = self._plugin_record(name)
            return self._plugin_installed(record) if record is not None and record["state"] == "published" else None
        return next((i for i in self.list(kind) if i.name == name), None)

    def _private_staging_path(self, plugin: str) -> Path:
        root = self.meta_root / "plugin-staging" / plugin
        root.mkdir(parents=True, exist_ok=True)
        return root / uuid.uuid4().hex

    @staticmethod
    def _remove_private_staging(path: Path) -> None:
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path, ignore_errors=True)
        else:
            path.unlink(missing_ok=True)

    @staticmethod
    def _directory_flags() -> int:
        no_follow = getattr(os, "O_NOFOLLOW", 0)
        if not no_follow:
            raise PackageError("当前系统不支持安全插件目录访问")
        return os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | no_follow

    @classmethod
    def _open_child_directory(cls, parent_fd: int, name: str) -> int:
        try:
            os.mkdir(name, dir_fd=parent_fd)
        except FileExistsError:
            pass
        return os.open(name, cls._directory_flags(), dir_fd=parent_fd)

    def _open_runtime_directory(self, *parts: str) -> int:
        """Open/create a runtime directory through a no-follow descriptor chain."""
        self.root.mkdir(parents=True, exist_ok=True)
        try:
            descriptor = os.open(self.root, self._directory_flags())
            try:
                for part in parts:
                    child = self._open_child_directory(descriptor, part)
                    os.close(descriptor)
                    descriptor = child
                return descriptor
            except BaseException:
                os.close(descriptor)
                raise
        except NotImplementedError as exc:
            raise PackageError("当前系统不支持安全插件目录访问") from exc

    @staticmethod
    def _link_or_copy_new_file(source: Path, leaf: str, directory_fd: int) -> bool:
        """Publish one complete file without replacing a visible destination."""
        try:
            os.link(source, leaf, dst_dir_fd=directory_fd, follow_symlinks=False)
            return True
        except NotImplementedError as exc:
            raise PackageError("当前系统不支持安全插件文件发布") from exc
        except FileExistsError:
            return False
        except OSError as exc:
            if exc.errno not in {errno.EXDEV, errno.EPERM, errno.EOPNOTSUPP}:
                raise

        # Cross-device publication may only use an unnamed inode. A random
        # dot file under the mounted target would still be sandbox-writable.
        tmpfile_flag = getattr(os, "O_TMPFILE", 0)
        if not tmpfile_flag or os.name != "posix":
            raise PackageError("当前系统不支持安全跨设备插件发布")
        source_mode = source.stat().st_mode & 0o777
        try:
            descriptor = os.open(".", os.O_WRONLY | tmpfile_flag, source_mode, dir_fd=directory_fd)
        except (NotImplementedError, OSError) as exc:
            raise PackageError("当前系统不支持安全跨设备插件发布") from exc
        try:
            with source.open("rb") as source_file, os.fdopen(descriptor, "wb", closefd=False) as destination:
                shutil.copyfileobj(source_file, destination)
            os.fchmod(descriptor, source_mode)
            if ResourceStore._link_unnamed(descriptor, leaf, directory_fd):
                return True
            return False
        finally:
            os.close(descriptor)

    @staticmethod
    def _link_unnamed(descriptor: int, leaf: str, directory_fd: int) -> bool:
        """Link an unnamed inode into place; False when one is already there.

        ``linkat(fd, "", …, AT_EMPTY_PATH)`` needs ``CAP_DAC_READ_SEARCH``, which
        ordinary deployment containers do not have — and without it the kernel
        reports ENOENT, so 插件包发布在容器里会静默失败。Reaching the same
        unnamed inode through ``/proc/self/fd/<fd>`` with AT_SYMLINK_FOLLOW
        publishes it unprivileged, and it creates the final name in one step, so
        no half-written file is ever visible under the sandbox-writable root.
        """
        libc = ctypes.CDLL(None, use_errno=True)
        encoded_leaf = ctypes.c_char_p(os.fsencode(leaf))
        # Prefer the unprivileged route; keep AT_EMPTY_PATH as a fallback for
        # environments without a mounted /proc.
        attempts = (
            (_AT_FDCWD, ctypes.c_char_p(os.fsencode(f"/proc/self/fd/{descriptor}")), _AT_SYMLINK_FOLLOW),
            (descriptor, ctypes.c_char_p(b""), _AT_EMPTY_PATH),
        )
        last_error = 0
        for source_dir_fd, source_path, flags in attempts:
            if libc.linkat(source_dir_fd, source_path, directory_fd, encoded_leaf, flags) == 0:
                return True
            last_error = ctypes.get_errno()
            if last_error == errno.EEXIST:
                return False
        raise OSError(last_error, os.strerror(last_error))


    def _stage_plugin_file(self, package: Path, plugin: str, relative: str) -> Path:
        source = package.joinpath(*relative.split("/"))
        tmp = self._private_staging_path(plugin)
        try:
            shutil.copy2(source, tmp)
            return tmp
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise

    def _publish_staged_runtime_file(self, source: Path, root_parts: tuple[str, ...], relative: str) -> None:
        descriptor = self._open_runtime_directory(*root_parts)
        try:
            parts = relative.split("/")
            for part in parts[:-1]:
                child = self._open_child_directory(descriptor, part)
                os.close(descriptor)
                descriptor = child
            self._link_or_copy_new_file(source, parts[-1], descriptor)
        finally:
            os.close(descriptor)

    def _ensure_staging_plugin_package(
        self, plugin: str, package: Path, package_files: tuple[str, ...], private_staging: list[Path]
    ) -> None:
        """Create only missing trusted package files through no-follow dirfds."""
        for relative in package_files:
            tmp = self._stage_plugin_file(package, plugin, relative)
            private_staging.append(tmp)
            try:
                self._publish_staged_runtime_file(tmp, ("plugins", plugin), relative)
            except OSError as exc:
                # Only an already-visible blocking path is preserved. Storage
                # faults must retain staging rather than publish a partial set.
                if exc.errno not in {errno.EEXIST, errno.ELOOP, errno.ENOTDIR}:
                    raise
            finally:
                self._remove_private_staging(tmp)

    def _stage_plugin_skill(self, plugin: str, skill: str, package: Path) -> Path:
        """Build one direct Skill in a host-only temporary directory."""
        source = package / "skills" / skill
        tmp = self._private_staging_path(plugin)
        try:
            shutil.copytree(source, tmp, symlinks=False)
            bundled_mcp = tmp / "mcp.json"
            if bundled_mcp.is_file() and not _keep_projected_skill_mcp(bundled_mcp):
                bundled_mcp.unlink(missing_ok=True)
            return tmp
        except BaseException:
            self._remove_private_staging(tmp)
            raise

    def _copy_staged_tree_create_only(self, source: Path, root_parts: tuple[str, ...]) -> None:
        """Merge a trusted tree via no-follow dirfds and no-clobber file links."""
        for path in sorted(source.rglob("*")):
            if not path.is_file() or path.is_symlink():
                continue
            relative = path.relative_to(source).as_posix()
            try:
                self._publish_staged_runtime_file(path, root_parts, relative)
            except OSError as exc:
                if exc.errno not in {errno.EEXIST, errno.ELOOP, errno.ENOTDIR}:
                    raise
                continue

    def _ensure_staging_plugin_projection(
        self, plugin: str, package: Path, inventory: tuple[str, ...], private_staging: list[Path]
    ) -> None:
        """Create only missing direct Skill content for one staging record."""
        for skill in inventory:
            tmp = self._stage_plugin_skill(plugin, skill, package)
            private_staging.append(tmp)
            self._copy_staged_tree_create_only(tmp, ("skills", plugin, skill))
            self._remove_private_staging(tmp)
        # Durable ownership marker lets daemon projection and prompt builders
        # distinguish trusted plugin namespaces from ordinary session Skills.
        marker = self.skill_root() / plugin / ".plugin-owner"
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.touch(exist_ok=True)


    def _install_plugin(
        self, name: str, digest: str, package: Path, *, source: str
    ) -> Installed:
        name = self.validate_resource_name("plugins", name)
        existing = self._plugin_record(name)
        if existing is not None and existing["state"] == "published":
            # Publication is immutable from the runtime tree's perspective.
            # A retry may update host-only status, but cannot repair user files.
            self._write_plugin_ownership(name, tuple(existing["inventory"]))
            return self._plugin_installed(existing)
        if existing is not None and existing["digest"] != digest:
            # A staging record pins both inventory and source digest. Mixing a
            # newer BH package into its missing targets would publish a hybrid.
            raise PackageError("插件暂存版本与当前安装版本不一致")

        # The first durable fact is the trusted package intent and its immutable
        # direct-Skill inventory. Neither is derived from the writable runtime.
        validate_plugin_manifest(package, expected_name=name)
        if existing is None:
            inventory = self.plugin_skill_inventory_from_package(package)
            sanitized_stages: list[tuple[str, Path]] = []
            try:
                for skill in inventory:
                    sanitized_stages.append((skill, self._stage_plugin_skill(name, skill, package)))
                projection_files = self._projection_files_from_sanitized_stages(sanitized_stages)
            finally:
                for _, stage in sanitized_stages:
                    self._remove_private_staging(stage)
            record = {
                "kind": "plugins", "name": name, "digest": digest, "source": source,
                "state": "staging", "inventory": list(inventory),
                "package_files": list(self.plugin_package_file_inventory(package)),
                "projection_files": list(projection_files),
            }
            if len(json.dumps(record, ensure_ascii=False).encode("utf-8")) > LIMITS.marker_bytes:
                raise PackageError("插件发布清单过大")
            self._write_plugin_record(record)
        else:
            record = existing

        private_staging: list[Path] = []
        try:
            self._ensure_staging_plugin_package(
                name, package, tuple(record["package_files"]), private_staging
            )
            if not self._package_files_present(name, tuple(record["package_files"])):
                raise PackageError("插件包不完整")
            self._ensure_staging_plugin_projection(
                name, package, tuple(record["inventory"]), private_staging
            )
            if not self._projection_files_present(name, tuple(record["projection_files"])):
                raise PackageError("插件技能投影不完整")
            self._write_plugin_ownership(name, tuple(record["inventory"]))
            # Both target paths are now either newly present or intentionally
            # preserved. One atomic host record flip makes the plugin usable.
            record = dict(record)
            record["state"] = "published"
            self._write_plugin_record(record)
        except BaseException:
            # Never delete or roll back a visible package/projection. Only the
            # private staging directories created in this call may be cleaned.
            for tmp in private_staging:
                self._remove_private_staging(tmp)
            raise
        with contextlib.suppress(OSError):
            self._set_plugin_status(name, "not_prepared")
        self._gc_plugin_cache(name, keep={digest})
        return self._plugin_installed(record)

    def install(self, kind: str, name: str, digest: str, package: Path, *, source: str = "account") -> Installed:
        """Install a resource; plugins use create-only two-state publication."""
        if kind == "plugins":
            return self._install_plugin(name, digest, package, source=source)
        target = self.dir(kind, name)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.parent / f".{name}.{uuid.uuid4().hex}.tmp"
        placeholder = self._meta_path(kind, name)
        fresh_meta = not placeholder.exists()
        if fresh_meta:
            placeholder.parent.mkdir(parents=True, exist_ok=True)
            placeholder.write_text(
                json.dumps({"kind": kind, "name": name, "digest": "", "source": source}), "utf-8"
            )
        try:
            shutil.copytree(package, tmp, symlinks=False)
            self._swap_in(tmp, target)
        except BaseException:
            shutil.rmtree(tmp, ignore_errors=True)
            if fresh_meta and not target.exists():
                self._meta_path(kind, name).unlink(missing_ok=True)
            raise
        record: dict = {"kind": kind, "name": name, "digest": digest, "source": source}
        if kind == "hooks":
            hook_file = target / "hook.json"
            if hook_file.is_file():
                record["sha256"] = hashlib.sha256(hook_file.read_bytes()).hexdigest()
        self._write_json_atomically(self._meta_path(kind, name), record)
        return Installed(kind, name, digest, source, target)

    def uninstall(self, kind: str, name: str) -> None:
        name = self.validate_resource_name(kind, name)
        if kind == "plugins":
            # Selection/account changes never authorize deletion of a visible
            # session tree. Forget only host publication metadata.
            self._meta_path(kind, name).unlink(missing_ok=True)
            with contextlib.suppress(OSError):
                self._set_plugin_status(name, "missing", "插件未安装或已从账号安装集合移除")
            self.cache_evict(kind, name)
            return
        shutil.rmtree(self.dir(kind, name), ignore_errors=True)
        self._meta_path(kind, name).unlink(missing_ok=True)
        self.cache_evict(kind, name)

    def _staging_plugin_digests(self, name: str) -> set[str]:
        """The session-scoped cache only needs this session's staging record."""
        record = self._plugin_record(name)
        if record is not None and record["state"] == "staging":
            return {record["digest"]}
        return set()


    def _gc_plugin_cache(self, name: str, *, keep: set[str]) -> None:
        base = self.plugin_cache_root / "plugins" / name
        if not base.is_dir():
            return
        retained = {self._cache_dir("plugins", name, digest).name for digest in keep}
        retained.update(
            self._cache_dir("plugins", name, digest).name
            for digest in self._staging_plugin_digests(name)
        )
        for candidate in base.iterdir():
            if candidate.is_dir() and not candidate.name.startswith(".") and candidate.name not in retained:
                shutil.rmtree(candidate, ignore_errors=True)

    def cache_evict(self, kind: str, name: str) -> None:
        if kind == "plugins" and _SAFE_SEGMENT_RE.fullmatch(name):
            self._gc_plugin_cache(name, keep=set())
        elif kind in KINDS and _SAFE_SEGMENT_RE.fullmatch(name):
            with self._cache_mutations.lock(self.cache_root):
                shutil.rmtree(self.cache_root / kind / name, ignore_errors=True)

    @staticmethod
    def _swap_in(tmp: Path, target: Path) -> None:
        old = target.parent / f".{target.name}.{uuid.uuid4().hex}.old"
        moved = False
        if target.exists():
            target.replace(old)
            moved = True
        try:
            tmp.replace(target)
        except BaseException:
            if moved and old.exists() and not target.exists():
                old.replace(target)
            raise
        if moved:
            shutil.rmtree(old, ignore_errors=True)

    def cleanup_stray(self) -> int:
        n = 0
        # Plugin staging is owned by an in-flight session mutation. This generic
        # sync cleanup runs outside that lock, so it must never guess whether a
        # host-only staging directory is orphaned. Failed calls remove their own
        # staging; session deletion purges the whole server-owned metadata root.
        # Workflows/hooks retain the last-good swap recovery protocol. Plugins
        # are deliberately absent: their visible files are never rollback data.
        for base in (self.root / "workflows", self.root / "hooks"):
            if not base.is_dir():
                continue
            for path in base.iterdir():
                if not (path.is_dir() and path.name.startswith(".")):
                    continue
                if path.name.endswith(".tmp"):
                    shutil.rmtree(path, ignore_errors=True)
                    n += 1
                elif path.name.endswith(".old"):
                    stem = path.name[1 : -len(".old")]
                    name, _, hexpart = stem.rpartition(".")
                    if len(hexpart) != 32 or not all(c in "0123456789abcdef" for c in hexpart) or not name:
                        shutil.rmtree(path, ignore_errors=True)
                        n += 1
                        continue
                    target = path.parent / name
                    if target.exists():
                        shutil.rmtree(path, ignore_errors=True)
                    else:
                        path.replace(target)
                    n += 1
        return n

    # ------------------------------------------------------------ 插件 → 技能池投影

    def skill_root(self) -> Path:
        return self.root / "skills"

    def plugin_skill_inventory(self, plugin: str) -> tuple[str, ...]:
        """Trusted direct-Skill inventory captured in the published Host record."""
        record = self._plugin_record(plugin)
        if record is None or record["state"] != "published":
            raise PackageError("插件技能清单不可读")
        return tuple(record["inventory"])

    def plugin_skill_names(self) -> set[str]:
        """Return plugin projection namespaces from the host-only inventory.

        The returned names are derived only from server-owned publication
        records.  The ``skills/`` tree is mounted into the session sandbox and
        is therefore not a trustworthy source of ownership (a user or an
        agent may remove or replace files there, including the old marker).
        Staging records are included so a partially published projection is
        excluded from daemon mirrors and native prompts as well.
        """
        names: set[str] = set()
        ownership_base = self.meta_root / "plugin-ownership"
        for path in ownership_base.glob("*.json") if ownership_base.is_dir() else ():
            name = path.name[: -len(".json")]
            if not _SAFE_SEGMENT_RE.fullmatch(name) or ".." in name:
                continue
            try:
                record = json.loads(path.read_text("utf-8"))
                if not isinstance(record, dict):
                    continue
                inventory = record.get("inventory")
                if record.get("kind") == "plugin-projection" and record.get("name") == name and isinstance(inventory, list) and inventory:
                    names.add(name)
            except (OSError, ValueError, RecursionError):
                pass
        # Existing sessions created before the ownership ledger was introduced
        # are upgraded from their immutable Host publication records.  This is
        # still server-owned metadata, never a marker under ``skills/``.
        publication_base = self.meta_root / "plugins"
        for path in publication_base.glob("*.json") if publication_base.is_dir() else ():
            name = path.name[: -len(".json")]
            if not _SAFE_SEGMENT_RE.fullmatch(name) or ".." in name:
                continue
            record = self._plugin_record(name)
            if record is not None and record["inventory"]:
                names.add(name)

        # Sessions created before the host-only ownership ledger existed may
        # have kept a legacy marker after their publication record was removed.
        # Migrate that one-time evidence into the host-only ledger; do not use
        # the marker as a live daemon/prompt decision afterwards.
        skill_root = self.skill_root()
        if skill_root.is_dir():
            legacy_plugin_names = {
                status.name
                for status in self.plugin_statuses()
                if status.status == "missing"
            }
            for namespace in skill_root.iterdir():
                if (
                    not namespace.is_dir()
                    or namespace.name in names
                    or namespace.name not in legacy_plugin_names
                    or not _SAFE_SEGMENT_RE.fullmatch(namespace.name)
                    or not (namespace / ".plugin-owner").is_file()
                ):
                    continue
                inventory = tuple(
                    child.name
                    for child in sorted(namespace.iterdir())
                    if child.is_dir()
                    and _SAFE_SEGMENT_RE.fullmatch(child.name)
                    and (child / "SKILL.md").is_file()
                )
                if inventory:
                    with contextlib.suppress(OSError):
                        self._write_plugin_ownership(namespace.name, inventory)
                    names.add(namespace.name)

            # A legacy marker may itself have been deleted.  Unknown projected
            # namespaces containing an MCP manifest are fail-closed: ordinary
            # document Skills remain eligible, while an unverifiable MCP tree
            # can never be mirrored to daemon or advertised to native prompts.
            for namespace in skill_root.iterdir():
                if (
                    not namespace.is_dir()
                    or namespace.name in names
                    or not _SAFE_SEGMENT_RE.fullmatch(namespace.name)
                ):
                    continue
                if any(
                    path.is_file() and path.name == "mcp.json"
                    for path in namespace.rglob("mcp.json")
                ):
                    names.add(namespace.name)
        return names

    def plugin_projection_files(self, plugin: str) -> tuple[str, ...]:
        record = self._plugin_record(plugin)
        if record is None or record["state"] != "published":
            raise PackageError("插件投影清单不可读")
        return tuple(record["projection_files"])

    def plugin_staging_digest(self, plugin: str) -> str | None:
        """Digest pinned by an unfinished publication, if any."""
        record = self._plugin_record(plugin)
        return record["digest"] if record is not None and record["state"] == "staging" else None

    @staticmethod
    def plugin_skill_inventory_from_package(package: Path) -> tuple[str, ...]:
        """Read direct Skills from a trusted cached package, never runtime files."""
        skills_dir = package / "skills"
        if skills_dir.is_symlink() or not skills_dir.is_dir():
            return ()
        return tuple(
            skill_dir.name
            for skill_dir in sorted(skills_dir.iterdir())
            if _SAFE_SEGMENT_RE.fullmatch(skill_dir.name)
            and ".." not in skill_dir.name
            and skill_dir.is_dir()
            and not skill_dir.is_symlink()
            and not (skill_dir / "SKILL.md").is_symlink()
            and (skill_dir / "SKILL.md").is_file()
        )

    def _runtime_files_present(self, root_parts: tuple[str, ...], files: tuple[str, ...]) -> bool:
        for relative in files:
            parts = root_parts + tuple(relative.split("/"))
            descriptors = []
            try:
                descriptor = os.open(self.root, self._directory_flags())
                descriptors.append(descriptor)
                for part in parts[:-1]:
                    descriptor = os.open(part, self._directory_flags(), dir_fd=descriptor)
                    descriptors.append(descriptor)
                file_descriptor = os.open(
                    parts[-1],
                    os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0),
                    dir_fd=descriptor,
                )
                try:
                    if not stat.S_ISREG(os.fstat(file_descriptor).st_mode):
                        return False
                finally:
                    os.close(file_descriptor)
            except (PackageError, OSError, NotImplementedError):
                return False
            finally:
                for fd in reversed(descriptors):
                    with contextlib.suppress(OSError):
                        os.close(fd)
        return True

    def _projection_files_present(self, plugin: str, files: tuple[str, ...]) -> bool:
        return self._runtime_files_present(("skills", plugin), files)

    def _package_files_present(self, plugin: str, files: tuple[str, ...]) -> bool:
        return self._runtime_files_present(("plugins", plugin), files)


    @staticmethod
    def _projection_files_from_sanitized_stages(
        stages: list[tuple[str, Path]],
    ) -> tuple[str, ...]:
        """Canonical leaf inventory from exactly the sanitized trees to publish."""
        files: list[str] = []
        for skill, root in stages:
            for path in sorted(root.rglob("*")):
                if not path.is_file() or path.is_symlink():
                    continue
                relative = f"{skill}/{path.relative_to(root).as_posix()}"
                if _safe_package_file_path(relative):
                    files.append(relative)
        return tuple(files)


    @staticmethod
    def plugin_package_file_inventory(package: Path) -> tuple[str, ...]:
        """Trusted regular files that a staging publication must make visible."""
        return tuple(
            relative
            for path in sorted(package.rglob("*"))
            if path.is_file()
            and not path.is_symlink()
            and _safe_package_file_path(relative := path.relative_to(package).as_posix())
        )


def validate_plugin_manifest(package: Path, *, expected_name: str | None = None) -> None:
    raw = read_manifest_bytes(package / "plugin.json", LIMITS.workflow_manifest_bytes)
    if raw is None:
        raise PackageError("插件缺少 plugin.json 或文件不可读")
    validate_plugin_manifest_bytes(raw, expected_name=expected_name)


def validate_plugin_manifest_bytes(raw: bytes, *, expected_name: str | None = None) -> None:
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError) as exc:
        raise PackageError(f"plugin.json 不是合法 JSON: {exc}") from exc
    import importlib.resources as resources
    schema = json.loads(resources.files(__package__).joinpath("plugin.schema.json").read_text("utf-8"))
    # The normative text (§5.2/§8.1) deliberately has narrower failure
    # boundaries than the published schema. Never mutate that vendored schema.
    if isinstance(data, dict):
        data = dict(data)
        for key in set(data) - set(schema["properties"]):
            logger.warning("plugin.json 未知字段 %r，忽略", key)
            del data[key]
        extensions = data.pop("extensions", {})
        if not isinstance(extensions, dict):
            logger.warning("plugin.json extensions 不是对象，忽略")
        # Namespace contents belong to their client implementation, not core
        # validation. Unsupported namespaces must not be validated (§8.1).
    err = next(Draft202012Validator(schema).iter_errors(data), None)
    if err is not None:
        location = ".".join(str(p) for p in err.path) or "根对象"
        label = {"additionalProperties": "additional properties", "required": "required property"}.get(err.validator, err.validator)
        raise PackageError(f"插件 manifest 校验失败({location}): {label}: {err.message}")
    # JSON Schema uses regex search; Python `$` also accepts a final newline.
    # The normative name character set applies to the entire value.
    if not re.fullmatch(schema["properties"]["name"]["pattern"], data["name"]):
        raise PackageError("插件 manifest 校验失败(name): 名称包含非法字符")
    if expected_name is not None and data.get("name") != expected_name:
        raise PackageError(f"插件 manifest 校验失败(name): 与 Hub 包名 {expected_name!r} 不一致")


__all__ = ["Installed", "KINDS", "PackageError", "PluginStatus", "ResourceStore", "validate_plugin_manifest", "validate_plugin_manifest_bytes"]
