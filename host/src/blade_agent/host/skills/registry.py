"""Skill registry with local/remote/session discovery."""

from __future__ import annotations

import asyncio
import logging
import re
import shutil
import threading
import time
import warnings
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import quote

import httpx

from ..llm.config import get_ssl_verify

# Re-exported (see `tests/test_skill_registry_stages.py`, `skills/__init__.py`
# and `_engine_skills.py` — they still import these privates from `registry`).
from ._types import ParallelMode, StageSpec, StepSpec  # noqa: F401
from .frontmatter import (
    extract_parallel_modes as _extract_parallel_modes,  # noqa: F401
)
from .frontmatter import (
    extract_skill_attrs_from_content as _extract_skill_attrs_from_content,
)
from .frontmatter import (
    extract_skill_meta_from_content as _extract_skill_meta_from_content,  # noqa: F401
)
from .frontmatter import (
    extract_stages as _extract_stages,  # noqa: F401
)
from .frontmatter import (
    parse_frontmatter as _parse_frontmatter,  # noqa: F401
)
from .frontmatter import (
    warn_unknown_stage_steps as _warn_unknown_stage_steps,
)
from .info import read_skill_id
from .registry_resources import (
    list_remote_scenario_resources as _list_remote_scenario_resources,
)
from .registry_url import normalized_registry_url, registry_enabled
from .registry_download import download_skill_impl
from .registry_files import (
    canonical_to_disk,
    common_destination as _common_destination,
    copy_skill_common,
    directories_match as _directories_match,
    disk_to_canonical,
    extract_skill_zip as _extract_skill_zip,
    registry_auth_headers as _registry_auth_headers,
    skill_id_parts as _skill_id_parts,
)
from .registry_query import (
    AUTO_SKILL_SEARCH_RESULT_LIMIT as _AUTO_SKILL_SEARCH_RESULT_LIMIT,
    extract_message_text as _extract_message_text,
    matches_query as _matches_query,
    should_auto_search,
)
from .registry_update import update_session_skill_impl

logger = logging.getLogger(__name__)

@dataclass(slots=True)
class SkillMeta:
    skill_id: str = ""
    display_name: str = ""
    dir_name: str = ""
    description: str = ""
    md_path: str = ""
    # "host"：md_path 是宿主文件路径（会话 / registry 下载 / 内置源，默认）。
    # "container"：md_path 是容器内路径（沙盒全局 ~/.agents/skills），需经 Docker
    # API 读取，宿主文件系统不可见。
    source_kind: str = "host"
    local: bool = True
    sandbox_type: str = "default"
    agent: str = ""
    _parsed_name: str = ""
    source_root: Path | None = None
    source_dir: Path | None = None
    stages: tuple[StageSpec, ...] = ()
    parallel_modes: tuple[ParallelMode, ...] = ()
    # Hub search metadata. ``None`` means the item did not come from Hub search.
    installed: bool | None = None
    score: float = 0.0

    def aliases(self) -> tuple[str, ...]:
        seen: set[str] = set()
        ordered: list[str] = []
        for value in (
            self.skill_id,
            self.dir_name,
            self.display_name,
            self._parsed_name,
        ):
            if not value or value in seen:
                continue
            seen.add(value)
            ordered.append(value)
        return tuple(ordered)


class SkillPathConflictError(ValueError):
    """Raised when two different skill directories claim the same alias."""

    def __init__(self, alias: str, existing_dir: Path, new_dir: Path) -> None:
        self.alias = alias
        self.existing_dir = existing_dir
        self.new_dir = new_dir
        super().__init__(
            f"skill alias conflict '{alias}': {existing_dir} <-> {new_dir}"
        )


async def read_host_skill_md(md_path: str) -> str:
    """读 ``source_kind="host"`` 技能的 SKILL.md。

    host 来源的 ``md_path`` 按定义就在服务端文件系统上（会话快照目录、registry
    下载结果）；容器 / daemon 来源声明 ``source_kind="container"``，由调用方走
    运行时 exec 读取，不会进到这里。放在 skills 模块是因为"host 来源技能的正文
    从哪里来"属于技能领域，tool_host 只负责把结果交给模型。

    读盘本身是同步的，放线程池执行，避免在 agent loop 的事件循环里阻塞。
    """
    return await asyncio.to_thread(Path(md_path).read_text, encoding="utf-8")


def _is_skipped_skill_dir(name: str) -> bool:
    """会话技能目录里不参与发现的条目。

    `.` 开头的是上传、快照替换等操作的中间目录（如 `.foo.incoming.<token>`）。
    技能名规则不允许以 `.` 开头，所以跳过它们不会漏掉真实技能；不跳过则会在文件
    还没写完时把半成品当成技能列出来，失败或进程退出后残留的中间目录也会一直被
    当作技能。
    """
    return name == "_common" or name.startswith(".")


class SkillRegistry:
    """Discover local skills and bridge remote registry lookup."""

    _DEFAULT_ORG = "default"
    _MAX_TREE_DEPTH = 6
    _SESSION_CATALOG_IDLE_TTL_SECONDS = 60 * 60
    _SESSION_CATALOG_SWEEP_INTERVAL_SECONDS = 60

    def __init__(
        self,
        source_paths: Sequence[Path] | Path = (),
        *,
        download_cache_path: Path | None = None,
        registry_url: str | None = None,
        skills_path: Path | None = None,
    ) -> None:
        if skills_path is not None:
            warnings.warn(
                "SkillRegistry(skills_path=...) is deprecated; use source_paths=[...]",
                DeprecationWarning,
                stacklevel=2,
            )
            if source_paths not in ((), []):
                raise ValueError("source_paths and skills_path cannot be used together")
            source_paths = (skills_path,)
        elif isinstance(source_paths, Path):
            source_paths = (source_paths,)

        self._source_paths = tuple(Path(path).resolve() for path in source_paths)
        self._download_cache_path = (
            Path(download_cache_path).resolve()
            if download_cache_path is not None
            else None
        )
        self._registry_url = normalized_registry_url(registry_url)
        self._skills: dict[str, SkillMeta] = {}
        self._body_cache: dict[str, str] = {}
        self._session_catalog_cache: dict[Path, tuple[float, list[SkillMeta]]] = {}
        self._session_catalog_lock = threading.RLock()
        self._session_catalog_last_sweep = 0.0
        for root in self._source_paths:
            self._scan(root)

    def _scan(self, root: Path) -> None:
        def register(alias: str, meta: SkillMeta) -> None:
            if not alias:
                return
            existing = self._skills.get(alias)
            if existing is not None and existing.source_dir != meta.source_dir:
                raise SkillPathConflictError(
                    alias,
                    existing.source_dir or Path(existing.md_path).parent,
                    meta.source_dir or Path(meta.md_path).parent,
                )
            self._skills[alias] = meta

        for md_file in sorted(root.rglob("*.md")):
            rel = md_file.relative_to(root)
            parts = rel.parts
            if "_common" in parts:
                continue
            if "versions" in parts:
                idx = parts.index("versions")
                dir_name = str(Path(*parts[:idx])) if idx > 0 else md_file.parent.name
            elif "commands" in parts:
                idx = parts.index("commands")
                dir_name = str(Path(*parts[idx : len(parts) - 1]))
            else:
                dir_parts = parts[:-1]
                dir_name = str(Path(*dir_parts)) if dir_parts else ""
            if not dir_name:
                continue
            content = md_file.read_text(encoding="utf-8")
            if md_file.name not in {"SKILL.md", "COMMAND.md"}:
                (
                    parsed_name,
                    description,
                    sandbox_type,
                    agent,
                    stages,
                    parallel_modes,
                ) = _extract_skill_attrs_from_content(content)
                if not parsed_name:
                    continue
            else:
                (
                    parsed_name,
                    description,
                    sandbox_type,
                    agent,
                    stages,
                    parallel_modes,
                ) = _extract_skill_attrs_from_content(content, dir_name)
            skill_id = disk_to_canonical(dir_name)
            source_dir = (root / dir_name).resolve()
            if stages:
                _warn_unknown_stage_steps(source_dir, stages)
            meta = SkillMeta(
                skill_id=skill_id,
                display_name=parsed_name
                if parsed_name and parsed_name != skill_id
                else "",
                dir_name=dir_name,
                description=description,
                md_path=str(md_file),
                sandbox_type=sandbox_type,
                agent=agent,
                _parsed_name=parsed_name or "",
                source_root=root,
                source_dir=source_dir,
                stages=stages,
                parallel_modes=parallel_modes,
            )
            for alias in (
                skill_id,
                dir_name,
                meta.display_name,
                meta._parsed_name,
            ):
                register(alias, meta)

    @property
    def count(self) -> int:
        return len({id(meta) for meta in self._skills.values()})

    @property
    def remote_configured(self) -> bool:
        return registry_enabled(self._registry_url)

    def _id_candidates(self, skill_name: str) -> list[str]:
        candidates = [skill_name]
        # skill_registry 侧常为 ``org/skill``（如 ``data/gis-plot-demo``）；本地扫描得到的 skill_id 多为最后一层目录名
        if "/" in skill_name:
            basename = skill_name.rsplit("/", 1)[-1].strip()
            if basename and basename not in candidates:
                candidates.append(basename)
        if "/" not in skill_name:
            candidates.append(f"{self._DEFAULT_ORG}/{skill_name}")
        return candidates

    def _resolve_name(self, name: str) -> str | None:
        if name in self._skills:
            return name
        canonical = disk_to_canonical(name)
        if canonical != name and canonical in self._skills:
            return canonical
        disk_name = canonical_to_disk(name)
        if disk_name != name and disk_name in self._skills:
            return disk_name
        for candidate in self._id_candidates(name):
            if candidate in self._skills:
                return candidate
        return None

    def has(self, name: str) -> bool:
        return self._resolve_name(name) is not None

    def get(self, name: str) -> SkillMeta:
        resolved = self._resolve_name(name)
        if resolved is None:
            raise KeyError(f"Skill '{name}' not found. Available: {self.names()}")
        return self._skills[resolved]

    def all_unique(self) -> list[SkillMeta]:
        seen: set[int] = set()
        result: list[SkillMeta] = []
        for meta in self._skills.values():
            if id(meta) in seen:
                continue
            seen.add(id(meta))
            result.append(meta)
        return result

    def names(self) -> list[str]:
        return [meta.skill_id for meta in self.all_unique()]

    def get_content(self, name: str) -> str:
        meta = self.get(name)
        return Path(meta.md_path).read_text(encoding="utf-8")

    def get_body(self, name: str, *, prefetched_content: str | None = None) -> str:
        if name in self._body_cache:
            return self._body_cache[name]

        content = prefetched_content
        if content is None:
            if self.has(name):
                content = self.get_content(name)
            else:
                content = self.fetch_remote_content(name)
        if content is None:
            raise KeyError(f"Skill '{name}' not found locally or remotely")
        fm_match = re.match(r"^---\n.*?\n---\n?(.*)", content, re.DOTALL)
        body = fm_match.group(1).strip() if fm_match else content
        self._body_cache[name] = body
        return body

    def referenced_skills(self, skill_name: str) -> list[str]:
        try:
            body = self.get_body(skill_name)
        except KeyError:
            return []
        seen: set[str] = set()
        referenced: list[str] = []
        for meta in self.all_unique():
            if meta.skill_id == skill_name:
                continue
            if not any(f"[[{alias}]]" in body for alias in meta.aliases()):
                continue
            if meta.skill_id in seen:
                continue
            seen.add(meta.skill_id)
            referenced.append(meta.skill_id)
        return referenced

    def _extract_refs(self, body: str) -> list[str]:
        seen: set[str] = set()
        result: list[str] = []
        for match in re.finditer(r"\[\[([^\]]+)\]\]", body):
            name = match.group(1)
            if name not in seen:
                seen.add(name)
                result.append(name)
        return result

    def _extract_namespace(self, skill_name: str) -> str:
        idx = skill_name.rfind("/")
        return skill_name[: idx + 1] if idx >= 0 else ""

    def _resolve_body(self, name: str, *, namespace: str) -> str | None:
        candidates = [f"{namespace}{name}"] if namespace else []
        candidates.append(name)
        for candidate in candidates:
            if candidate in self._body_cache:
                return self._body_cache[candidate]
            try:
                return self.get_body(candidate)
            except KeyError:
                continue
        return None

    def _resolve_ref_skill_id(self, name: str, *, namespace: str) -> str:
        candidates = [f"{namespace}{name}"] if namespace else []
        candidates.append(name)
        for candidate in candidates:
            resolved = self._resolve_name(candidate)
            if resolved is None:
                continue
            return self._skills[resolved].skill_id
        return name

    def _build_tree_recursive(
        self,
        refs: list[str],
        prefix: str,
        ancestors: set[str],
        expanded: set[str],
        lines: list[str],
        *,
        depth: int,
        namespace: str,
    ) -> None:
        if depth > self._MAX_TREE_DEPTH:
            return
        index = 0
        for name in refs:
            resolved_skill_id = self._resolve_ref_skill_id(name, namespace=namespace)
            if resolved_skill_id in ancestors:
                index += 1
                num = f"{prefix}{index}" if prefix else str(index)
                lines.append(f"{num} {resolved_skill_id} (循环引用)")
                continue
            if resolved_skill_id in expanded:
                index += 1
                num = f"{prefix}{index}" if prefix else str(index)
                lines.append(f"{num} {resolved_skill_id} (已展开)")
                continue
            child_body = self._resolve_body(name, namespace=namespace)
            if child_body is None:
                continue
            index += 1
            num = f"{prefix}{index}" if prefix else str(index)
            lines.append(f"{num} {resolved_skill_id}")
            expanded.add(resolved_skill_id)
            child_refs = [
                ref
                for ref in self._extract_refs(child_body)
                if self._resolve_ref_skill_id(ref, namespace=namespace)
                != resolved_skill_id
            ]
            if child_refs:
                self._build_tree_recursive(
                    child_refs,
                    f"{num}.",
                    ancestors | {resolved_skill_id},
                    expanded,
                    lines,
                    depth=depth + 1,
                    namespace=namespace,
                )

    def build_skill_tree(self, skill_name: str) -> str | None:
        try:
            body = self.get_body(skill_name)
        except KeyError:
            return None
        refs = self._extract_refs(body)
        if not refs:
            return None
        lines: list[str] = []
        self._build_tree_recursive(
            refs,
            "",
            set(),
            set(),
            lines,
            depth=1,
            namespace=self._extract_namespace(skill_name),
        )
        return "\n".join(lines) if lines else None

    def metadata_xml(self, only: list[str] | None = None) -> str:
        lines = ["<available_skills>"]
        for info in self.all_unique():
            skill_id = info.skill_id
            if only and skill_id not in only:
                continue
            lines.append("  <skill>")
            lines.append(f"    <name>{skill_id}</name>")
            lines.append(f"    <description>{info.description}</description>")
            lines.append("  </skill>")
        lines.append("</available_skills>")
        return "\n".join(lines)

    def count_installed_skills(self, token: str | None) -> tuple[bool, int]:
        """查询当前登录用户在远程 registry 已安装的技能数量。

        Why: 技能商店展示从"全局可用数量"改为"当前用户已安装数量"，需要透传
        Casdoor token 给 skill_registry 的 ``/api/me/skills`` 端点。
        Returns: ``(query_ok, installed_count)``。query_ok=False 表示未配置
        registry、缺少 token 或远程拒绝，count 恒为 0。
        """
        if not registry_enabled(self._registry_url) or not token:
            return False, 0
        try:
            response = httpx.get(
                f"{self._registry_url}/api/me/skills",
                headers={"Authorization": f"Bearer {token}"},
                timeout=5,
                verify=get_ssl_verify(),
            )
            response.raise_for_status()
            data = response.json()
            if not isinstance(data, dict):
                return True, 0
            total = data.get("total")
            if isinstance(total, int) and not isinstance(total, bool):
                return True, total
            skills = data.get("skills")
            if isinstance(skills, list):
                return True, len(skills)
            return True, 0
        except Exception as exc:
            logger.warning(
                "count_installed_skills failed: %s %s", type(exc).__name__, exc
            )
            return False, 0

    def list_installed_skills(self, token: str | None) -> list[dict[str, object]]:
        """列出当前用户在远程 registry 已安装的所有 skill。

        透传 token 给 registry 的 ``/api/me/skills``，原样返回 skills 数组。
        未配置 registry / 缺少 token / 远程拒绝时返回空列表。
        """
        if not registry_enabled(self._registry_url) or not token:
            return []
        try:
            response = httpx.get(
                f"{self._registry_url}/api/me/skills",
                headers={"Authorization": f"Bearer {token}"},
                timeout=5,
                verify=get_ssl_verify(),
            )
            response.raise_for_status()
            data = response.json()
            if not isinstance(data, dict):
                return []
            skills = data.get("skills")
            if not isinstance(skills, list):
                return []
            return [item for item in skills if isinstance(item, dict)]
        except Exception as exc:
            logger.warning(
                "list_installed_skills failed: %s %s", type(exc).__name__, exc
            )
            return []

    def list_store_skills(
        self, token: str | None, *, limit: int = 1000
    ) -> dict[str, object]:
        """列出远程 registry 技能商店的可见技能（透传 ``/api/skills``）。

        条目自带当前用户维度的 ``is_installed``——导航「技能」页用它区分
        已安装/未安装。同时透传 ``total``，前端据此发现"商店比一页多"并
        提示截断，而不是静默丢掉第 limit+1 条起的技能（可能含已安装的）。
        未配置 registry / 缺少 token / 远程拒绝时返回空结果。
        """
        # ok=False 表示"没拿到结果"（未配置/无凭证/请求失败），前端据此展示
        # 可重试的错误态；不能让商店接口单独挂掉伪装成"空商店"。
        failed: dict[str, object] = {"skills": [], "total": 0, "ok": False}
        if not registry_enabled(self._registry_url) or not token:
            return failed
        try:
            response = httpx.get(
                f"{self._registry_url}/api/skills",
                params={"limit": str(limit)},
                headers={"Authorization": f"Bearer {token}"},
                timeout=10,
                verify=get_ssl_verify(),
            )
            response.raise_for_status()
            data = response.json()
            if not isinstance(data, dict):
                return failed
            skills = data.get("skills")
            if not isinstance(skills, list):
                return failed
            items = [item for item in skills if isinstance(item, dict)]
            total = data.get("total")
            return {
                "skills": items,
                "total": total if isinstance(total, int) and total >= 0 else len(items),
                "ok": True,
            }
        except Exception as exc:
            logger.warning("list_store_skills failed: %s %s", type(exc).__name__, exc)
            return failed

    def list_remote_scenario_resources(
        self,
        token: str | None,
        *,
        limit: int = 500,
    ) -> list[dict[str, object]]:
        return _list_remote_scenario_resources(self._registry_url, token, limit=limit)

    @staticmethod
    def _normalize_session_skills_root(session_skills_root: Path | None) -> Path | None:
        if session_skills_root is None:
            return None
        root = Path(session_skills_root)
        if root.name == "skills":
            return root
        candidate = root / ".agents" / "skills"
        if candidate.exists():
            return candidate
        return root

    def get_session_skills(self, session_skills_root: Path | None) -> list[SkillMeta]:
        skills_dir = self._normalize_session_skills_root(session_skills_root)
        if skills_dir is None:
            return []
        cache_key = skills_dir.resolve()
        now = time.monotonic()
        with self._session_catalog_lock:
            if (
                now - self._session_catalog_last_sweep
                >= self._SESSION_CATALOG_SWEEP_INTERVAL_SECONDS
            ):
                for path, (last_access, _) in tuple(
                    self._session_catalog_cache.items()
                ):
                    if now - last_access >= self._SESSION_CATALOG_IDLE_TTL_SECONDS:
                        self._session_catalog_cache.pop(path, None)
                self._session_catalog_last_sweep = now
            cached = self._session_catalog_cache.get(cache_key)
            if cached is not None:
                self._session_catalog_cache[cache_key] = (now, cached[1])
                return list(cached[1])
        if not skills_dir.exists():
            return []

        skills: list[SkillMeta] = []
        seen_dirs: set[Path] = set()
        for child_dir in sorted(
            entry for entry in skills_dir.iterdir() if entry.is_dir()
        ):
            if _is_skipped_skill_dir(child_dir.name):
                continue
            child_meta = self._session_skill_meta_from_dir(skills_dir, child_dir)
            if child_meta is not None:
                skills.append(child_meta)
                seen_dirs.add(child_dir.resolve())
            for dir_path in sorted(
                entry for entry in child_dir.iterdir() if entry.is_dir()
            ):
                if (
                    _is_skipped_skill_dir(dir_path.name)
                    or dir_path.resolve() in seen_dirs
                ):
                    continue
                meta = self._session_skill_meta_from_dir(skills_dir, dir_path)
                if meta is None:
                    continue
                skills.append(meta)
        with self._session_catalog_lock:
            self._session_catalog_cache[cache_key] = (now, skills)
        return list(skills)

    def invalidate_session_skills(self, session_skills_root: Path | None) -> None:
        """Drop one derived session catalog after changing its files."""
        skills_dir = self._normalize_session_skills_root(session_skills_root)
        if skills_dir is None:
            return
        with self._session_catalog_lock:
            self._session_catalog_cache.pop(skills_dir.resolve(), None)

    @staticmethod
    def _session_skill_meta_from_dir(
        skills_dir: Path, dir_path: Path
    ) -> SkillMeta | None:
        dir_name = dir_path.relative_to(skills_dir).as_posix()
        md_path = None
        for candidate_name in ("SKILL.md", "COMMAND.md"):
            candidate = dir_path / candidate_name
            if candidate.exists():
                md_path = candidate
                break
        if md_path is None:
            return None
        content = md_path.read_text(encoding="utf-8")
        name, description, sandbox_type, agent, stages, parallel_modes = (
            _extract_skill_attrs_from_content(
                content,
                fallback_name=disk_to_canonical(dir_name),
            )
        )
        skill_id = read_skill_id(dir_path) or disk_to_canonical(dir_name)
        return SkillMeta(
            skill_id=skill_id,
            display_name=name if name and name != skill_id else "",
            dir_name=dir_name,
            description=description,
            md_path=str(md_path),
            sandbox_type=sandbox_type,
            agent=agent,
            _parsed_name=name or "",
            source_root=skills_dir.resolve(),
            source_dir=dir_path.resolve(),
            stages=stages,
            parallel_modes=parallel_modes,
        )

    def search(
        self,
        query: str,
        top_k: int = 10,
        *,
        session_dir: Path | None = None,
        registry_token: str | None = None,
        session_only: bool = False,
    ) -> list[SkillMeta]:
        session_skills_root = self._normalize_session_skills_root(session_dir)
        seen: set[str] = set()
        results: list[SkillMeta] = []
        for session_skill in self.get_session_skills(session_skills_root):
            key = session_skill.skill_id
            if key in seen:
                continue
            if _matches_query(
                query,
                session_skill.skill_id,
                session_skill.display_name,
                session_skill._parsed_name,
                session_skill.description,
            ):
                seen.add(key)
                results.append(session_skill)

        if session_only:
            return results[:top_k]

        for local_skill in self.all_unique():
            key = local_skill.skill_id
            if key in seen:
                continue
            if _matches_query(
                query,
                local_skill.skill_id,
                local_skill.display_name,
                local_skill._parsed_name,
                local_skill.description,
            ):
                seen.add(key)
                results.append(local_skill)

        for remote_skill in self.search_hub(
            query,
            top_k=top_k,
            registry_token=registry_token,
        ):
            if remote_skill.skill_id in seen:
                continue
            seen.add(remote_skill.skill_id)
            results.append(remote_skill)
        return results[:top_k]

    def search_hub(
        self,
        query: str,
        top_k: int = 10,
        *,
        registry_token: str | None = None,
    ) -> list[SkillMeta]:
        """Search the visible Blade Hub catalog, never the local filesystem.

        Hub already returns ``is_installed`` for the authenticated user. Fetch a
        bounded relevance candidate set and group installed results first while
        preserving Hub relevance order inside each group.
        """
        if not registry_enabled(self._registry_url) or not registry_token:
            return []
        candidate_limit = min(100, max(top_k * 3, top_k + 10))
        params: dict[str, str | list[str]] = {
            "q": query,
            "limit": str(candidate_limit),
        }
        try:
            response = httpx.get(
                f"{self._registry_url}/api/skills/search",
                params=params,
                headers=_registry_auth_headers(registry_token),
                timeout=20,
                verify=get_ssl_verify(),
            )
            response.raise_for_status()
            payload = response.json()
            items = payload.get("results", []) if isinstance(payload, dict) else []
        except Exception as exc:
            logger.warning("Blade Hub search failed: %s", exc)
            return []

        results: list[SkillMeta] = []
        seen: set[str] = set()
        for item in items:
            if not isinstance(item, dict):
                continue
            skill_id = str(item.get("id") or item.get("name") or "").strip()
            if not skill_id or skill_id in seen:
                continue
            seen.add(skill_id)
            # 以安装（star）为准。preinstalled 只是"平台预置精选"标记，预置
            # 技能可被卸载；卸载后 use 链路 installed_only=True 只能拿到占位
            # SKILL.md，必须重装——把 preinstalled 并进来会让智能体跳过安装。
            installed = bool(item.get("is_installed"))
            raw_score = item.get("score", 0.0)
            score = float(raw_score) if isinstance(raw_score, int | float) else 0.0
            results.append(
                SkillMeta(
                    skill_id=skill_id,
                    display_name=str(
                        item.get("display_name") or item.get("title") or ""
                    ).strip(),
                    dir_name=skill_id,
                    description=str(item.get("description") or ""),
                    md_path="",
                    local=False,
                    _parsed_name=str(item.get("name") or "").strip(),
                    installed=installed,
                    score=score,
                )
            )
        results.sort(key=lambda item: item.installed is not True)
        return results[:top_k]

    def install_hub_skill(
        self,
        skill_id: str,
        *,
        registry_token: str | None,
    ) -> None:
        """Install (star) one Skill in Blade Hub for the current user."""
        if not registry_enabled(self._registry_url):
            raise RuntimeError("Blade Hub is not configured")
        if not registry_token:
            raise RuntimeError("Blade Hub authentication is unavailable")
        org, skill_name = _skill_id_parts(skill_id)
        response = httpx.post(
            f"{self._registry_url}/api/me/skills/"
            f"{quote(org, safe='')}/{quote(skill_name, safe='')}/install",
            headers=_registry_auth_headers(registry_token),
            timeout=20,
            verify=get_ssl_verify(),
        )
        response.raise_for_status()

    def auto_search(
        self,
        message: object,
        *,
        session_dir: Path | None = None,
        registry_token: str | None = None,
        top_k: int = _AUTO_SKILL_SEARCH_RESULT_LIMIT,
    ) -> list[SkillMeta]:
        if not should_auto_search(message):
            return []
        return self.search_hub(
            _extract_message_text(message),
            top_k=top_k,
            registry_token=registry_token,
        )

    def fetch_remote_content(
        self,
        remote_id: str,
        *,
        registry_token: str | None = None,
        installed_only: bool = False,
    ) -> str | None:
        if not registry_enabled(self._registry_url):
            return None
        for candidate in self._id_candidates(remote_id):
            try:
                encoded_path = quote(candidate, safe="/")
                response = httpx.get(
                    f"{self._registry_url}/api/skills/{encoded_path}",
                    # installed_only：仅 agent 可达的 REST get 端点传 true，没装回提示
                    # 文本（get 只返文本、不落盘，无缓存/绑定副作用）。系统/默认 false。
                    params={"installed_only": "true"} if installed_only else None,
                    headers=_registry_auth_headers(registry_token),
                    timeout=10,
                    verify=get_ssl_verify(),
                )
                response.raise_for_status()
                return response.json().get("content")
            except Exception as exc:
                logger.debug("fetch_remote_content '%s': %s", candidate, exc)
        logger.warning("Failed to fetch skill '%s'", remote_id)
        return None

    def download_skill(
        self,
        skill_name: str,
        dest_dir: Path | None = None,
        *,
        registry_token: str | None = None,
        installed_only: bool = False,
    ) -> SkillMeta | None:
        meta = download_skill_impl(
            self,
            skill_name,
            dest_dir,
            skill_meta_type=SkillMeta,
            skill_id_parts=_skill_id_parts,
            canonical_to_disk=canonical_to_disk,
            extract_skill_zip=_extract_skill_zip,
            directories_match=_directories_match,
            registry_token=registry_token,
            installed_only=installed_only,
        )
        if meta is not None and dest_dir is not None:
            self.invalidate_session_skills(dest_dir)
        return meta

    def update_session_skill(
        self,
        current: SkillMeta,
        session_root: Path,
        *,
        registry_token: str | None = None,
    ) -> SkillMeta | None:
        """Replace one installed session Skill with its latest Hub version."""
        return update_session_skill_impl(
            self,
            current,
            session_root,
            common_destination=_common_destination,
            directories_match=_directories_match,
            registry_token=registry_token,
        )

    def resolve_skill(
        self,
        skill_name: str,
        dest_dir: Path,
        *,
        registry_token: str | None = None,
        installed_only: bool = False,
    ) -> SkillMeta | None:
        source_meta = self.get(skill_name) if self.has(skill_name) else None
        resolved_name = source_meta.skill_id if source_meta is not None else skill_name
        flat_name = canonical_to_disk(resolved_name)
        dest_skill_dir = dest_dir / flat_name
        for md_name in ("SKILL.md", "COMMAND.md"):
            dest_md = dest_skill_dir / md_name
            if dest_md.exists():
                if source_meta is not None and source_meta.source_dir is not None:
                    copy_skill_common(Path(source_meta.source_dir), dest_dir, flat_name)
                content = dest_md.read_text(encoding="utf-8")
                (
                    parsed_name,
                    description,
                    sandbox_type,
                    agent,
                    stages,
                    parallel_modes,
                ) = _extract_skill_attrs_from_content(content, resolved_name)
                resolved_skill_id = read_skill_id(dest_skill_dir) or disk_to_canonical(
                    flat_name
                )
                meta = SkillMeta(
                    skill_id=resolved_skill_id,
                    display_name=(
                        parsed_name
                        if parsed_name and parsed_name != resolved_skill_id
                        else ""
                    ),
                    dir_name=flat_name,
                    description=description,
                    md_path=str(dest_md),
                    sandbox_type=sandbox_type,
                    agent=agent,
                    _parsed_name=parsed_name or "",
                    source_root=dest_dir.resolve(),
                    source_dir=dest_skill_dir.resolve(),
                    stages=stages,
                    parallel_modes=parallel_modes,
                )
                self.invalidate_session_skills(dest_dir)
                return meta

        if source_meta is not None:
            meta = source_meta
            src_dir = meta.source_dir
            if src_dir is not None and src_dir.is_dir():
                dest_skill_dir = dest_dir / flat_name
                copy_skill_common(src_dir, dest_dir, flat_name)
                shutil.copytree(src_dir, dest_skill_dir, dirs_exist_ok=True)
                dest_md_path = dest_skill_dir / Path(meta.md_path).relative_to(src_dir)
                resolved = SkillMeta(
                    skill_id=meta.skill_id or disk_to_canonical(flat_name),
                    display_name=meta.display_name,
                    dir_name=flat_name,
                    description=meta.description,
                    md_path=str(dest_md_path),
                    sandbox_type=meta.sandbox_type,
                    agent=meta.agent,
                    _parsed_name=meta._parsed_name,
                    source_root=dest_dir.resolve(),
                    source_dir=dest_skill_dir.resolve(),
                    # 透传 frontmatter 声明，否则首次拷贝到 session 的 skill 会丢
                    # stages/parallel_modes，ensure_primary_skill_ready 写出的
                    # primary-skill.json 骨架为空，ship-attack v2 页面失效。
                    stages=meta.stages,
                    parallel_modes=meta.parallel_modes,
                )
                self.invalidate_session_skills(dest_dir)
                return resolved

        return self.download_skill(
            skill_name,
            dest_dir,
            registry_token=registry_token,
            installed_only=installed_only,
        )
