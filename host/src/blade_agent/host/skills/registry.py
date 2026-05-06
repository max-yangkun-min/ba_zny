"""Skill registry with local/remote/session discovery."""

from __future__ import annotations

import hashlib
import io
import json
import logging
import re
import shutil
import stat
import warnings
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import quote
from zipfile import ZipFile, ZipInfo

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
from .registry_resources import list_remote_scenario_resources as _list_remote_scenario_resources
from .registry_url import normalized_registry_url, registry_enabled

logger = logging.getLogger(__name__)

SKILL_REGISTRY_URL = normalized_registry_url()
_AUTO_SKILL_SEARCH_RESULT_LIMIT = 5
_AUTO_SKILL_SEARCH_MIN_LENGTH = 18
_AUTO_SKILL_SEARCH_SKIP_SHORT_LENGTH = 8
_AUTO_SKILL_SEARCH_KEYWORDS = (
    "如何",
    "怎么",
    "为什么",
    "帮我",
    "请帮",
    "修复",
    "排查",
    "实现",
    "设计",
    "分析",
    "搜索",
    "查找",
    "技能",
    "skill",
    "报错",
    "错误",
    "问题",
    "安装",
    "配置",
    "代码",
    "review",
    "评审",
    "重构",
    "优化",
)
_AUTO_SKILL_SEARCH_SKIP_RE = re.compile(
    r"^\s*(?:"
    r"你好|您好|嗨|哈喽|在吗|"
    r"hi|hello|hey|"
    r"好的|好|ok|okay|收到|明白|嗯|哦|行|可以|"
    r"继续|继续吧|接着|继续一下|"
    r"谢谢|多谢|thanks?|thx"
    r")[\s!！?？~。,.，、]*$",
    re.IGNORECASE,
)


def canonical_to_disk(canonical_id: str) -> str:
    return canonical_id


def disk_to_canonical(dir_name: str) -> str:
    return dir_name


def _skill_id_parts(skill_id: str) -> tuple[str, str]:
    if "/" not in skill_id:
        return SkillRegistry._DEFAULT_ORG, skill_id
    org, basename = skill_id.split("/", 1)
    if not org or not basename or "/" in basename:
        raise ValueError(f"Invalid skill id: {skill_id}")
    return org, basename


def _common_destination(dest_root: Path, dir_name: str) -> Path | None:
    parts = Path(dir_name).parts
    if len(parts) < 2:
        return None
    return dest_root / parts[0] / "_common"


def _tree_digest(root: Path) -> str:
    digest = hashlib.sha256()
    for path in sorted(root.rglob("*"), key=lambda item: item.relative_to(root).as_posix()):
        rel = path.relative_to(root).as_posix()
        digest.update(rel.encode("utf-8"))
        if path.is_symlink():
            digest.update(b"\0link\0")
            digest.update(str(path.readlink()).encode("utf-8"))
        elif path.is_dir():
            digest.update(b"\0dir\0")
        elif path.is_file():
            digest.update(b"\0file\0")
            digest.update(path.read_bytes())
        else:
            digest.update(b"\0other\0")
    return digest.hexdigest()


def _directories_match(left: Path, right: Path) -> bool:
    return _tree_digest(left) == _tree_digest(right)


def copy_skill_common(source_skill_dir: Path, dest_root: Path, dir_name: str) -> None:
    """Copy an org-level ``_common`` directory next to a mirrored skill.

    ``dir_name`` is display-oriented path text such as ``org/skill``. It is not
    a stable skill identifier; callers should continue using ``skill_id`` for
    identity and cache keys.
    """

    source_common = source_skill_dir.parent / "_common"
    if not source_common.is_dir():
        return

    dest_common = _common_destination(dest_root, dir_name)
    if dest_common is None:
        return

    if dest_common.exists():
        if _directories_match(source_common, dest_common):
            return
        raise ValueError(
            f"Conflicting _common content for organization '{dest_common.parent.name}'"
        )

    dest_common.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(source_common, dest_common)


def _zip_is_symlink(member: ZipInfo) -> bool:
    mode = member.external_attr >> 16
    return stat.S_IFMT(mode) == stat.S_IFLNK


def _validate_zip_member(member: ZipInfo) -> Path:
    raw_name = member.filename
    if "\\" in raw_name:
        raise ValueError(f"Zip member must use POSIX paths: {raw_name}")
    rel_path = Path(raw_name)
    if (
        rel_path.is_absolute()
        or ".." in rel_path.parts
        or (rel_path.parts and re.match(r"^[A-Za-z]:", rel_path.parts[0]))
    ):
        raise ValueError(f"Zip path traversal: {raw_name}")
    if not rel_path.parts:
        raise ValueError("Zip member path is empty")
    for part in rel_path.parts:
        if part.lower() == "_common" and part != "_common":
            raise ValueError("_common directory name must be lowercase")
    if len(rel_path.parts) == 1 and not member.is_dir():
        raise ValueError(f"Zip top-level files are not supported: {raw_name}")
    return rel_path


def _validate_symlink_target(link_path: Path, target_text: str, extract_root: Path) -> None:
    if "\\" in target_text:
        raise ValueError(f"Zip symlink points outside archive: {link_path}")
    target = Path(target_text)
    if target.is_absolute() or (target.parts and re.match(r"^[A-Za-z]:", target.parts[0])):
        raise ValueError(f"Zip symlink points outside archive: {link_path}")
    resolved_target = (link_path.parent / target).resolve(strict=False)
    if not resolved_target.is_relative_to(extract_root.resolve()):
        raise ValueError(f"Zip symlink points outside archive: {link_path}")


def _extract_skill_zip(zf: ZipFile, extract_root: Path) -> set[str]:
    top_level_dirs: set[str] = set()
    for member in zf.infolist():
        rel_path = _validate_zip_member(member)
        top_level_dirs.add(rel_path.parts[0])
        target = extract_root / rel_path
        if not target.resolve(strict=False).is_relative_to(extract_root.resolve()):
            raise ValueError(f"Zip path traversal: {member.filename}")
        if member.is_dir():
            target.mkdir(parents=True, exist_ok=True)
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        if _zip_is_symlink(member):
            link_target = zf.read(member).decode("utf-8")
            _validate_symlink_target(target, link_target, extract_root)
            target.symlink_to(link_target)
            continue
        with zf.open(member) as src, target.open("wb") as dst:
            shutil.copyfileobj(src, dst)
    return top_level_dirs


@dataclass(slots=True)
class SkillMeta:
    skill_id: str = ""
    display_name: str = ""
    dir_name: str = ""
    description: str = ""
    md_path: str = ""
    local: bool = True
    sandbox_type: str = "default"
    agent: str = ""
    _parsed_name: str = ""
    source_root: Path | None = None
    source_dir: Path | None = None
    stages: tuple[StageSpec, ...] = ()
    parallel_modes: tuple[ParallelMode, ...] = ()

    def aliases(self) -> tuple[str, ...]:
        seen: set[str] = set()
        ordered: list[str] = []
        for value in (self.skill_id, self.dir_name, self.display_name, self._parsed_name):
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
        super().__init__(f"skill alias conflict '{alias}': {existing_dir} <-> {new_dir}")


def _extract_message_text(message: object) -> str:
    if isinstance(message, str):
        return message.strip()
    if isinstance(message, list):
        parts: list[str] = []
        for item in message:
            if not isinstance(item, dict) or item.get("type") != "text":
                continue
            text = item.get("text")
            if isinstance(text, str) and text.strip():
                parts.append(text.strip())
        return "\n".join(parts).strip()
    return str(message).strip()


def _query_fragments(query: str) -> set[str]:
    normalized = re.sub(r"\s+", "", query.lower())
    fragments: set[str] = {
        token
        for token in re.findall(r"[a-z0-9]+", normalized)
        if len(token) >= 2
    }
    for chunk in re.findall(r"[\u4e00-\u9fff]+", normalized):
        if len(chunk) >= 2:
            fragments.add(chunk)
        max_size = min(4, len(chunk))
        for size in range(2, max_size + 1):
            for index in range(len(chunk) - size + 1):
                fragments.add(chunk[index : index + size])
    return fragments


def _matches_query(query: str, *texts: str) -> bool:
    lowered_texts = [text.lower() for text in texts if text]
    query_lower = query.lower()
    if any(query_lower in text or text in query_lower for text in lowered_texts):
        return True
    fragments = _query_fragments(query)
    return any(fragment in text for fragment in fragments for text in lowered_texts)


def should_auto_search(message: object) -> bool:
    text = _extract_message_text(message)
    if not text:
        return False

    normalized = re.sub(r"\s+", " ", text).strip()
    if not normalized or normalized.startswith("/"):
        return False
    if _AUTO_SKILL_SEARCH_SKIP_RE.fullmatch(normalized):
        return False
    if len(normalized) < _AUTO_SKILL_SEARCH_SKIP_SHORT_LENGTH:
        return False

    lowered = normalized.lower()
    if any(keyword in lowered for keyword in _AUTO_SKILL_SEARCH_KEYWORDS):
        return True
    if ("?" in normalized or "？" in normalized) and len(normalized) >= 6:
        return True
    return len(normalized) >= _AUTO_SKILL_SEARCH_MIN_LENGTH


class SkillRegistry:
    """Discover local skills and bridge remote registry lookup."""

    _DEFAULT_ORG = "default"
    _MAX_TREE_DEPTH = 6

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
            Path(download_cache_path).resolve() if download_cache_path is not None else None
        )
        self._registry_url = normalized_registry_url(registry_url)
        self._skills: dict[str, SkillMeta] = {}
        self._body_cache: dict[str, str] = {}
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
                parsed_name, description, sandbox_type, agent, stages, parallel_modes = (
                    _extract_skill_attrs_from_content(content)
                )
                if not parsed_name:
                    continue
            else:
                parsed_name, description, sandbox_type, agent, stages, parallel_modes = (
                    _extract_skill_attrs_from_content(content, dir_name)
                )
            skill_id = disk_to_canonical(dir_name)
            source_dir = (root / dir_name).resolve()
            if stages:
                _warn_unknown_stage_steps(source_dir, stages)
            meta = SkillMeta(
                skill_id=skill_id,
                display_name=parsed_name if parsed_name and parsed_name != skill_id else "",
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
                if self._resolve_ref_skill_id(ref, namespace=namespace) != resolved_skill_id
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
            logger.warning("count_installed_skills failed: %s %s", type(exc).__name__, exc)
            return False, 0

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
        candidate = root / ".agent" / "skills"
        if candidate.exists():
            return candidate
        return root

    def get_session_skills(self, session_skills_root: Path | None) -> list[SkillMeta]:
        skills_dir = self._normalize_session_skills_root(session_skills_root)
        if skills_dir is None:
            return []
        if not skills_dir.exists():
            return []

        skills: list[SkillMeta] = []
        seen_dirs: set[Path] = set()
        for child_dir in sorted(entry for entry in skills_dir.iterdir() if entry.is_dir()):
            if child_dir.name == "_common":
                continue
            child_meta = self._session_skill_meta_from_dir(skills_dir, child_dir)
            if child_meta is not None:
                skills.append(child_meta)
                seen_dirs.add(child_dir.resolve())
            for dir_path in sorted(entry for entry in child_dir.iterdir() if entry.is_dir()):
                if dir_path.name == "_common" or dir_path.resolve() in seen_dirs:
                    continue
                meta = self._session_skill_meta_from_dir(skills_dir, dir_path)
                if meta is None:
                    continue
                skills.append(meta)
        return skills

    @staticmethod
    def _session_skill_meta_from_dir(skills_dir: Path, dir_path: Path) -> SkillMeta | None:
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

    @staticmethod
    def _scenario_skill_candidates(session_dir: Path | None) -> list[str]:
        if session_dir is None:
            return []
        root = Path(session_dir)
        candidate_paths = [root / ".agent" / "scenario" / "config.json"]
        if root.name == ".agent":
            candidate_paths.append(root / "scenario" / "config.json")
        if root.name == "skills":
            candidate_paths.append(root.parent / "scenario" / "config.json")

        config_path = next((path for path in candidate_paths if path.exists()), None)
        if config_path is None:
            return []

        try:
            payload = json.loads(config_path.read_text(encoding="utf-8"))
        except Exception as exc:
            logger.warning("Failed to load scenario config '%s': %s", config_path, exc)
            return []

        raw_skills = payload.get("skills") if isinstance(payload, dict) else None
        if not isinstance(raw_skills, list):
            return []

        seen: set[str] = set()
        candidates: list[str] = []
        for item in raw_skills:
            if not isinstance(item, str):
                continue
            skill_id = item.strip()
            if not skill_id or skill_id in seen:
                continue
            seen.add(skill_id)
            candidates.append(skill_id)
        return candidates

    def search(
        self,
        query: str,
        top_k: int = 10,
        *,
        session_dir: Path | None = None,
        registry_token: str | None = None,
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

        # Remote 搜索需要 Casdoor token 以走 installed_only 语义；没有 token 时
        # 直接跳过，避免把全局结果回给未授权用户、违反"已安装范围"契约。
        if registry_enabled(self._registry_url) and registry_token:
            params: dict[str, str | list[str]] = {
                "q": query,
                "limit": str(top_k + 10),
                "installed_only": "true",
            }
            scenario_candidates = self._scenario_skill_candidates(session_dir)
            if scenario_candidates:
                params["candidates"] = scenario_candidates
            try:
                response = httpx.get(
                    f"{self._registry_url}/api/skills/search",
                    params=params,
                    headers={"Authorization": f"Bearer {registry_token}"},
                    timeout=20,
                    verify=get_ssl_verify(),
                )
                response.raise_for_status()
                for item in response.json().get("results", []):
                    skill_id = item.get("id", item.get("name", ""))
                    if not skill_id or skill_id in seen:
                        continue
                    seen.add(skill_id)
                    results.append(
                        SkillMeta(
                            skill_id=skill_id,
                            display_name=str(
                                item.get("display_name") or item.get("title") or ""
                            ).strip(),
                            dir_name=skill_id,
                            description=item.get("description", ""),
                            md_path="",
                            local=False,
                            _parsed_name=str(item.get("name", "")).strip(),
                        )
                    )
            except Exception as exc:
                logger.warning("Registry search failed: %s", exc)
        return results[:top_k]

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
        return self.search(
            _extract_message_text(message),
            top_k=top_k,
            session_dir=session_dir,
            registry_token=registry_token,
        )

    def fetch_remote_content(self, remote_id: str) -> str | None:
        if not registry_enabled(self._registry_url):
            return None
        for candidate in self._id_candidates(remote_id):
            try:
                encoded_path = quote(candidate, safe="/")
                response = httpx.get(
                    f"{self._registry_url}/api/skills/{encoded_path}",
                    timeout=10,
                    verify=get_ssl_verify(),
                )
                response.raise_for_status()
                return response.json().get("content")
            except Exception as exc:
                logger.debug("fetch_remote_content '%s': %s", candidate, exc)
        logger.warning("Failed to fetch skill '%s'", remote_id)
        return None

    def download_skill(self, skill_name: str, dest_dir: Path | None = None) -> SkillMeta | None:
        if not registry_enabled(self._registry_url):
            return None
        target_dir = Path(dest_dir).resolve() if dest_dir is not None else self._download_cache_path
        if target_dir is None:
            raise RuntimeError(
                "no writable skill source; configure a writable BLADE_SKILL_PATHS entry "
                "or set BLADE_SKILL_DOWNLOAD_CACHE"
            )
        try:
            response = None
            resolved_skill_id = skill_name
            for candidate in self._id_candidates(skill_name):
                try:
                    encoded_path = quote(candidate, safe="/")
                    response = httpx.get(
                        f"{self._registry_url}/api/skills/{encoded_path}/download",
                        timeout=30,
                        verify=get_ssl_verify(),
                    )
                    response.raise_for_status()
                    resolved_skill_id = candidate
                    break
                except Exception:
                    response = None
            if response is None:
                raise RuntimeError(f"Download failed for all candidates of '{skill_name}'")

            org, skill_basename = _skill_id_parts(resolved_skill_id)
            resolved_skill_id = f"{org}/{skill_basename}"
            target_dir.mkdir(parents=True, exist_ok=True)
            safe_tmp_name = re.sub(r"[^A-Za-z0-9_.-]+", "_", f"{org}_{skill_basename}")
            extract_dir = target_dir / f".tmp_{safe_tmp_name}"
            if extract_dir.exists():
                shutil.rmtree(extract_dir)
            extract_dir.mkdir(parents=True, exist_ok=True)
            try:
                with ZipFile(io.BytesIO(response.content)) as zf:
                    top_level_dirs = _extract_skill_zip(zf, extract_dir)

                if "_common" in top_level_dirs:
                    source_common = extract_dir / "_common"
                    if not source_common.is_dir():
                        raise ValueError("Downloaded _common entry must be a directory")
                    dest_common = target_dir / org / "_common"
                    if dest_common.exists():
                        if not _directories_match(source_common, dest_common):
                            raise ValueError(
                                f"Conflicting _common content for organization '{org}'"
                            )
                    else:
                        dest_common.parent.mkdir(parents=True, exist_ok=True)
                        shutil.move(str(source_common), str(dest_common))

                skill_dirs = sorted(
                    name
                    for name in top_level_dirs
                    if name != "_common" and (extract_dir / name).is_dir()
                )
                if skill_basename not in skill_dirs:
                    raise ValueError(
                        f"Downloaded skill zip does not contain '{skill_basename}/'"
                    )

                for basename in skill_dirs:
                    source_skill_dir = extract_dir / basename
                    dest_skill_dir = target_dir / org / basename
                    if dest_skill_dir.exists():
                        shutil.rmtree(dest_skill_dir)
                    dest_skill_dir.parent.mkdir(parents=True, exist_ok=True)
                    shutil.move(str(source_skill_dir), str(dest_skill_dir))
            finally:
                shutil.rmtree(extract_dir, ignore_errors=True)

            canonical_dir = target_dir / org / skill_basename
            final_md = None
            for md_name in ("SKILL.md", "COMMAND.md"):
                candidate = canonical_dir / md_name
                if candidate.exists():
                    final_md = candidate
                    break
            if final_md is None:
                logger.warning("Downloaded skill '%s' has no SKILL.md/COMMAND.md", skill_name)
                return None

            content = final_md.read_text(encoding="utf-8")
            parsed_name, description, sandbox_type, agent, stages, parallel_modes = (
                _extract_skill_attrs_from_content(content, resolved_skill_id)
            )
            final_skill_id = read_skill_id(canonical_dir) or resolved_skill_id
            final_dir_name = canonical_to_disk(final_skill_id)
            return SkillMeta(
                skill_id=final_skill_id,
                display_name=(
                    parsed_name
                    if parsed_name and parsed_name != final_skill_id
                    else ""
                ),
                dir_name=final_dir_name,
                description=description,
                md_path=str(final_md),
                local=False,
                sandbox_type=sandbox_type,
                agent=agent,
                _parsed_name=parsed_name or "",
                source_root=target_dir,
                source_dir=(target_dir / final_dir_name).resolve(),
                stages=stages,
                parallel_modes=parallel_modes,
            )
        except Exception as exc:
            logger.warning("Failed to download skill '%s': %s", skill_name, exc)
            return None

    def resolve_skill(self, skill_name: str, dest_dir: Path) -> SkillMeta | None:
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
                parsed_name, description, sandbox_type, agent, stages, parallel_modes = (
                    _extract_skill_attrs_from_content(content, resolved_name)
                )
                resolved_skill_id = read_skill_id(dest_skill_dir) or disk_to_canonical(
                    flat_name
                )
                return SkillMeta(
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

        if source_meta is not None:
            meta = source_meta
            src_dir = meta.source_dir
            if src_dir is not None and src_dir.is_dir():
                dest_skill_dir = dest_dir / flat_name
                copy_skill_common(src_dir, dest_dir, flat_name)
                shutil.copytree(src_dir, dest_skill_dir, dirs_exist_ok=True)
                dest_md_path = dest_skill_dir / Path(meta.md_path).relative_to(src_dir)
                return SkillMeta(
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

        return self.download_skill(skill_name, dest_dir)
