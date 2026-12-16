"""Skill registry with Hub lookup and session snapshot discovery."""

from __future__ import annotations

import asyncio
import logging
import re
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Literal
from urllib.parse import quote

import httpx

from ..llm.config import get_ssl_verify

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
from .frontmatter import warn_unknown_stage_steps as _warn_unknown_stage_steps
from .info import read_skill_id
from .registry_resources import (
    list_remote_scenario_resources as _list_remote_scenario_resources,
)
from .registry_url import normalized_registry_url, registry_enabled
from .registry_download import download_skill_impl
from .registry_errors import SkillHubError
from .registry_files import (
    canonical_to_disk,
    copy_skill_common,  # noqa: F401 - shared snapshot helper
    common_destination as _common_destination,
    directories_match as _directories_match,
    disk_to_canonical,
    extract_skill_zip as _extract_skill_zip,
    registry_auth_headers as _registry_auth_headers,
    skill_id_parts as _skill_id_parts,
)
from .registry_query import (
    matches_query as _matches_query,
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
    # 主体是固定流程(flows/main.yaml)。Hub 结果按 Hub 报的;本地技能为 None,按目录现查。
    has_flow: bool | None = None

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


_STORE_MAX_PAGES = 10


StoreSort = Literal["mix", "installs", "calls", "newest"]


class SkillRegistry:
    """Discover session snapshots and bridge Hub lookup."""

    _DEFAULT_ORG = "default"
    _MAX_TREE_DEPTH = 6
    _SESSION_CATALOG_IDLE_TTL_SECONDS = 60 * 60
    _SESSION_CATALOG_SWEEP_INTERVAL_SECONDS = 60

    def __init__(self, *, registry_url: str | None = None) -> None:
        self._registry_url = normalized_registry_url(registry_url)
        self._body_cache: dict[str, str] = {}
        self._session_catalog_cache: dict[Path, tuple[float, list[SkillMeta]]] = {}
        self._session_catalog_lock = threading.RLock()
        self._session_catalog_last_sweep = 0.0

    @property
    def remote_configured(self) -> bool:
        return registry_enabled(self._registry_url)

    def _id_candidates(self, skill_name: str) -> list[str]:
        candidates = [skill_name]
        if "/" in skill_name:
            basename = skill_name.rsplit("/", 1)[-1].strip()
            if basename and basename not in candidates:
                candidates.append(basename)
        if "/" not in skill_name:
            candidates.append(f"{self._DEFAULT_ORG}/{skill_name}")
        return candidates


    def get_body(self, name: str, *, prefetched_content: str | None = None) -> str:
        if name in self._body_cache:
            return self._body_cache[name]

        content = prefetched_content
        if content is None:
            content = self.fetch_remote_content(name)
        if content is None:
            raise KeyError(f"Skill '{name}' not found locally or remotely")
        fm_match = re.match(r"^---\n.*?\n---\n?(.*)", content, re.DOTALL)
        body = fm_match.group(1).strip() if fm_match else content
        self._body_cache[name] = body
        return body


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
                timeout=timeout,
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

    def list_installed_skills(self, token: str | None, *, require_success: bool = False, raise_on_error: bool = False, timeout: float = 5) -> list[dict[str, object]]:
        """列出当前用户在远程 registry 已安装的所有 skill。

        透传 token 给 registry 的 ``/api/me/skills``，原样返回 skills 数组。
        未配置 registry / 缺少 token / 远程拒绝时返回空列表。
        """
        if not registry_enabled(self._registry_url) or not token:
            if require_success or raise_on_error:
                raise ValueError("无法验证 Hub 已安装技能：请检查 Hub 配置和当前用户登录状态")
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
                raise ValueError("invalid Hub skill catalog")
            skills = data.get("skills")
            if not isinstance(skills, list):
                raise ValueError("invalid Hub skill catalog")
            total = data.get("total")
            if require_success and isinstance(total, int) and total > len(skills):
                raise ValueError("incomplete Hub installed skill catalog")
            return [item for item in skills if isinstance(item, dict)]
        except Exception as exc:
            if raise_on_error:
                raise
            logger.warning(
                "list_installed_skills failed: %s %s", type(exc).__name__, exc
            )
            if require_success:
                raise ValueError("无法验证 Hub 已安装技能：Hub 请求失败，请检查服务后重试") from exc
            return []

    def list_store_skills(
        self, token: str | None, *, limit: int = 1000, sort: StoreSort | None = None,
        raise_on_error: bool = False, timeout: float = 10,
    ) -> dict[str, object]:
        """列出远程 registry 技能商店的可见技能（透传 ``/api/skills``）。

        条目自带当前用户维度的 ``is_installed``——导航「技能」页用它区分
        已安装/未安装。同时透传 ``total``，前端据此发现"商店比一页多"并
        提示截断，而不是静默丢掉第 limit+1 条起的技能（可能含已安装的）。
        未配置 registry / 缺少 token / 远程拒绝时返回空结果。
        """
        failed: dict[str, object] = {"skills": [], "total": 0, "ok": False}
        if not registry_enabled(self._registry_url) or not token:
            if raise_on_error:
                raise ValueError("Hub unavailable")
            return failed
        deadline = time.monotonic() + timeout

        def fetch_page(params: dict[str, str]) -> httpx.Response:
            remaining = deadline - time.monotonic() if raise_on_error else timeout
            if remaining <= 0:
                raise httpx.ReadTimeout("catalog read deadline")
            return httpx.get(
                f"{self._registry_url}/api/skills",
                params=params,
                headers={"Authorization": f"Bearer {token}"},
                timeout=remaining,
                verify=get_ssl_verify(),
            )

        try:
            visible: list[dict] = []
            hidden = 0
            offset = 0
            total = 0
            for _ in range(_STORE_MAX_PAGES):
                params = {"limit": str(limit), "offset": str(offset)}
                if sort is not None:
                    params["sort"] = sort
                response = fetch_page(params)
                if offset == 0 and sort is not None and response.status_code in (400, 422):
                    # Older Hub may reject the sort option or accept only "calls".
                    sort = None
                    params.pop("sort")
                    response = fetch_page(params)
                response.raise_for_status()
                data = response.json()
                if not isinstance(data, dict):
                    return failed
                skills = data.get("skills")
                if not isinstance(skills, list):
                    return failed
                items = [item for item in skills if isinstance(item, dict)]
                page_visible = [item for item in items if not item.get("admin_view")]
                hidden += len(items) - len(page_visible)
                visible.extend(page_visible)
                raw_total = data.get("total")
                total = (
                    raw_total
                    if isinstance(raw_total, int) and raw_total >= 0
                    else offset + len(skills)
                )
                offset += len(skills)
                if not skills or offset >= total:
                    break
            return {
                "skills": visible[:limit],
                "total": max(len(visible[:limit]), total - hidden),
                "ok": True,
            }
        except Exception as exc:
            if raise_on_error:
                raise
            logger.warning("list_store_skills failed: %s %s", type(exc).__name__, exc)
            return failed

    def preview_store_skill(self, skill_id: str, token: str | None) -> dict | None:
        org, sep, name = skill_id.partition("/")
        if not sep or any(
            re.fullmatch(r"[\w][\w.-]*", part) is None for part in (org, name)
        ):
            return None
        if not registry_enabled(self._registry_url) or not token:
            return None
        try:
            response = httpx.get(
                f"{self._registry_url}/api/skills/{quote(org, safe='')}/{quote(name, safe='')}",
                params={"meta_only": "true"},
                headers={"Authorization": f"Bearer {token}"},
                timeout=10,
                verify=get_ssl_verify(),
            )
            response.raise_for_status()
            detail = response.json()
            if isinstance(detail, dict) and not detail.get("admin_view"):
                detail.pop("content", None)
                return detail
        except (httpx.HTTPError, ValueError) as exc:
            logger.warning("preview_store_skill failed: %s", type(exc).__name__)
        return None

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
        if stages:
            _warn_unknown_stage_steps(dir_path, stages)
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
            has_flow=(dir_path / "flows" / "main.yaml").is_file(),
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

        try:
            remote_skills = self.search_hub(
                query,
                top_k=top_k,
                registry_token=registry_token,
            )
        except SkillHubError as exc:
            logger.warning(
                "Hub search unavailable during combined skill search; returning local matches: %s",
                exc,
            )
            remote_skills = []

        for remote_skill in remote_skills:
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
            items = payload.get("results") if isinstance(payload, dict) else None
            if not isinstance(items, list):
                raise ValueError("invalid search results")
        except httpx.HTTPError as exc:
            raise SkillHubError.from_request(exc) from exc
        except ValueError as exc:
            raise SkillHubError(502, "Blade Hub 返回了无法识别的技能搜索结果") from exc

        results: list[SkillMeta] = []
        seen: set[str] = set()
        for item in items:
            if not isinstance(item, dict):
                continue
            skill_id = str(item.get("id") or item.get("name") or "").strip()
            if not skill_id or skill_id in seen:
                continue
            seen.add(skill_id)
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
                    has_flow=bool(item.get("has_flow")),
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
            raise SkillHubError(503, "Blade Hub 未配置")
        if not registry_token:
            raise SkillHubError(401, "缺少 Blade Hub 访问凭据，请重新登录后重试")
        org, skill_name = _skill_id_parts(skill_id)
        try:
            response = httpx.post(
                f"{self._registry_url}/api/me/skills/"
                f"{quote(org, safe='')}/{quote(skill_name, safe='')}/install",
                headers=_registry_auth_headers(registry_token),
                timeout=20,
                verify=get_ssl_verify(),
            )
            response.raise_for_status()
        except httpx.HTTPError as exc:
            raise SkillHubError.from_request(exc) from exc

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
        dest_dir: Path,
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
        resolved_name = skill_name
        flat_name = canonical_to_disk(resolved_name)
        dest_skill_dir = dest_dir / flat_name
        for md_name in ("SKILL.md", "COMMAND.md"):
            dest_md = dest_skill_dir / md_name
            if dest_md.exists():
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

        return self.download_skill(
            skill_name,
            dest_dir,
            registry_token=registry_token,
            installed_only=installed_only,
        )
