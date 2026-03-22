"""Discover SKILL.md files and extract skill metadata."""

from __future__ import annotations

import logging
import os
import re
from enum import Enum
from pathlib import Path
from urllib.parse import quote

import httpx
from pydantic import BaseModel

logger = logging.getLogger(__name__)

# ==================== Skill Registry config ====================
SKILL_REGISTRY_URL = os.environ.get("SKILL_REGISTRY_URL", "http://localhost:8765")


class SkillType(str, Enum):
    ATOMIC = "atomic"
    COMPOSITE = "composite"


class SkillMeta(BaseModel):
    """Lightweight skill metadata for planning."""

    name: str
    dir_name: str
    description: str
    md_path: str = ""  # absolute path to SKILL.md on disk (empty for remote-only)
    local: bool = True  # True=local, False=remote registry
    type: SkillType = SkillType.ATOMIC
    context: str | None = None  # "fork" or None


# Type aliases for conceptual clarity (PRD: Command = composite, Skill = atomic)
Command = SkillMeta
Skill = SkillMeta


def _extract_skill_meta_from_content(
    content: str, fallback_name: str = ""
) -> tuple[str, str, str | None]:
    """Extract (name, description, context) from markdown content with YAML frontmatter."""
    fm_match = re.match(r"^---\n(.*?)\n---\n", content, re.DOTALL)
    if not fm_match:
        return fallback_name, "", None
    fm = _parse_frontmatter(fm_match.group(1))
    name = fm.get("name", fallback_name).strip()
    description = fm.get("description", "").strip()
    context_val = fm.get("context", "").strip() or None
    if context_val and context_val != "fork":
        logger.warning(
            "Invalid context value '%s' in frontmatter, ignoring", context_val
        )
        context_val = None
    return name, description, context_val


class SkillRegistry:
    """Discovers local skills and delegates search to remote registry."""

    def __init__(self, skills_path: Path | None = None) -> None:
        self._skills_path = skills_path
        self._skills: dict[str, SkillMeta] = {}
        self._body_cache: dict[str, str] = {}
        if skills_path:
            self._scan()

    def _scan(self) -> None:
        assert self._skills_path is not None
        for md_file in sorted(self._skills_path.rglob("*.md")):
            # Versioned layout: <skill_dir>/versions/<ver>/SKILL.md
            # or: commands/<skill_dir>/versions/<ver>/COMMAND.md
            rel = md_file.relative_to(self._skills_path)
            parts = rel.parts
            if "versions" in parts:
                versions_idx = parts.index("versions")
                dir_name = (
                    str(Path(*parts[:versions_idx]))
                    if versions_idx > 0
                    else md_file.parent.name
                )
            elif "commands" in parts:
                # Unversioned: commands/<name>/COMMAND.md → dir_name = commands/<name>
                cmd_idx = parts.index("commands")
                dir_name = str(Path(*parts[cmd_idx : len(parts) - 1]))
            else:
                dir_name = md_file.parent.name
            content = md_file.read_text(encoding="utf-8")

            # Infer type from directory structure (commands/ = composite)
            skill_type = SkillType.ATOMIC
            for p in parts:
                if p == "commands":
                    skill_type = SkillType.COMPOSITE
                    break

            if md_file.name == "SKILL.md" or md_file.name == "COMMAND.md":
                name, description, context = _extract_skill_meta_from_content(
                    content, dir_name
                )
                if md_file.name == "COMMAND.md":
                    skill_type = SkillType.COMPOSITE
                info = SkillMeta(
                    name=name,
                    dir_name=dir_name,
                    description=description,
                    md_path=str(md_file),
                    type=skill_type,
                    context=context,
                )
                if name in self._skills:
                    logger.warning(
                        "Skill name conflict: '%s' from %s overwrites %s",
                        name,
                        md_file,
                        self._skills[name].md_path,
                    )
                self._skills[name] = info
                if dir_name != name:
                    if dir_name in self._skills and id(self._skills[dir_name]) != id(
                        info
                    ):
                        logger.warning(
                            "Skill alias conflict: '%s' from %s overwrites %s",
                            dir_name,
                            md_file,
                            self._skills[dir_name].md_path,
                        )
                    self._skills[dir_name] = info
            else:
                name, description, context = _extract_skill_meta_from_content(content)
                if not name:
                    continue
                info = SkillMeta(
                    name=name,
                    dir_name=dir_name,
                    description=description,
                    md_path=str(md_file),
                    type=skill_type,
                    context=context,
                )
                if name in self._skills:
                    logger.warning(
                        "Skill name conflict: '%s' from %s skipped (kept %s)",
                        name,
                        md_file,
                        self._skills[name].md_path,
                    )
                else:
                    self._skills[name] = info

    @property
    def count(self) -> int:
        return len(set(id(v) for v in self._skills.values()))

    def has(self, name: str) -> bool:
        return name in self._skills

    def get(self, name: str) -> SkillMeta:
        if name in self._skills:
            return self._skills[name]
        raise KeyError(f"Skill '{name}' not found. Available: {self.names()}")

    def names(self) -> list[str]:
        return [s.name for s in self.all_unique()]

    def all_unique(self) -> list[SkillMeta]:
        """Return deduplicated list of skills."""
        seen_ids: set[int] = set()
        result: list[SkillMeta] = []
        for v in self._skills.values():
            if id(v) not in seen_ids:
                seen_ids.add(id(v))
                result.append(v)
        return result

    def get_content(self, name: str) -> str:
        """Read full SKILL.md content."""
        meta = self.get(name)
        return Path(meta.md_path).read_text(encoding="utf-8")

    def get_body(self, name: str, *, prefetched_content: str | None = None) -> str:
        """Get body (everything after frontmatter) of a skill's SKILL.md.

        Works for both local and remote skills. Remote content is fetched
        via ``fetch_remote_content`` and cached in ``_body_cache``.
        Pass *prefetched_content* to avoid a redundant remote fetch.
        """
        if name in self._body_cache:
            return self._body_cache[name]
        if prefetched_content is not None:
            content = prefetched_content
        elif self.has(name):
            content = self.get_content(name)
        else:
            # Fall back to remote
            content = self.fetch_remote_content(name)
            if content is None:
                raise KeyError(f"Skill '{name}' not found locally or remotely")
        fm_match = re.match(r"^---\n.*?\n---\n?(.*)", content, re.DOTALL)
        body = fm_match.group(1).strip() if fm_match else content
        self._body_cache[name] = body
        return body

    def referenced_skills(self, skill_name: str) -> list[str]:
        """Return names of other registered skills referenced via [[name]] in body."""
        try:
            body = self.get_body(skill_name)
        except KeyError:
            return []
        return [
            info.name
            for info in self.all_unique()
            if info.name != skill_name and f"[[{info.name}]]" in body
        ]

    def _extract_refs(self, body: str) -> list[str]:
        """Extract [[name]] references from body, in order, deduped."""
        seen: set[str] = set()
        result: list[str] = []
        for m in re.finditer(r"\[\[([^\]]+)\]\]", body):
            name = m.group(1)
            if name not in seen:
                seen.add(name)
                result.append(name)
        return result

    _MAX_TREE_DEPTH = 6

    def _extract_namespace(self, skill_name: str) -> str:
        """Extract namespace prefix, e.g. ``default/_foo`` -> ``default/``."""
        idx = skill_name.rfind("/")
        return skill_name[: idx + 1] if idx >= 0 else ""

    def build_skill_tree(self, skill_name: str) -> str | None:
        """Recursively build a numbered tree of ``[[...]]`` references."""
        try:
            body = self.get_body(skill_name)
        except KeyError:
            return None
        refs = self._extract_refs(body)
        if not refs:
            return None

        lines: list[str] = []
        expanded: set[str] = set()
        namespace = self._extract_namespace(skill_name)
        self._build_tree_recursive(
            refs, "", set(), expanded, lines, depth=1, namespace=namespace
        )
        return "\n".join(lines) if lines else None

    def _resolve_body(self, name: str, *, namespace: str) -> str | None:
        """Return body for *name*, preferring the caller namespace."""
        names = [f"{namespace}{name}"] if namespace else []
        names.append(name)
        for candidate in names:
            if candidate in self._body_cache:
                return self._body_cache[candidate]
            try:
                return self.get_body(candidate)
            except KeyError:
                continue
        return None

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
        idx = 0
        for name in refs:
            if name in ancestors:
                idx += 1
                num = f"{prefix}{idx}" if prefix else str(idx)
                lines.append(f"{num} {name} (循环引用)")
                continue
            if name in expanded:
                idx += 1
                num = f"{prefix}{idx}" if prefix else str(idx)
                lines.append(f"{num} {name} (已展开)")
                continue
            # Only include references whose body is resolvable
            child_body = self._resolve_body(name, namespace=namespace)
            if child_body is None:
                continue
            idx += 1
            num = f"{prefix}{idx}" if prefix else str(idx)
            lines.append(f"{num} {name}")
            expanded.add(name)
            child_refs = self._extract_refs(child_body)
            child_refs = [r for r in child_refs if r != name]
            if child_refs:
                self._build_tree_recursive(
                    child_refs,
                    f"{num}.",
                    ancestors | {name},
                    expanded,
                    lines,
                    depth=depth + 1,
                    namespace=namespace,
                )

    def metadata_xml(self, only: list[str] | None = None) -> str:
        """Generate <available_skills> XML for planner prompts."""
        lines = ["<available_skills>"]
        for info in self.all_unique():
            if only and info.name not in only:
                continue
            lines.append("  <skill>")
            lines.append(f"    <name>{info.name}</name>")
            lines.append(f"    <description>{info.description}</description>")
            lines.append("  </skill>")
        lines.append("</available_skills>")
        return "\n".join(lines)

    # ==================== Remote registry API ====================

    def check_remote(self) -> tuple[bool, int]:
        """Check remote registry connectivity.

        Returns (connected, remote_skill_count).
        """
        if not SKILL_REGISTRY_URL:
            return False, 0
        try:
            resp = httpx.get(f"{SKILL_REGISTRY_URL}/health", timeout=3)
            resp.raise_for_status()
            data = resp.json()
            return True, int(data.get("skill_count", 0))
        except Exception:
            return False, 0

    def search(
        self,
        query: str,
        top_k: int = 10,
        *,
        max_commands: int = 2,
        max_skills: int = 10,
    ) -> list[SkillMeta]:
        """Search skills, returning Command ×max_commands + Skill ×max_skills.

        Remote results carry type/context from the registry API.
        Local skills are included only if they match the query (simple keyword match).
        Results are grouped by type and truncated per group.
        """
        seen: set[str] = set()
        results: list[SkillMeta] = []

        # Remote: semantic search (already ranked by relevance)
        if SKILL_REGISTRY_URL:
            try:
                resp = httpx.get(
                    f"{SKILL_REGISTRY_URL}/skills/search",
                    params={"q": query, "limit": max_commands + max_skills + 10},
                    timeout=20,
                )
                resp.raise_for_status()
                for item in resp.json().get("results", []):
                    skill_id = item.get("id", item.get("name", ""))
                    if not skill_id or skill_id in seen:
                        continue
                    raw_type = item.get("type", "atomic")
                    skill_type = (
                        SkillType.COMPOSITE
                        if raw_type == "composite"
                        else SkillType.ATOMIC
                    )
                    raw_ctx = item.get("context")
                    context = raw_ctx if raw_ctx == "fork" else None
                    results.append(
                        SkillMeta(
                            name=skill_id,
                            dir_name=skill_id,
                            description=item.get("description", ""),
                            md_path="",
                            local=False,
                            type=skill_type,
                            context=context,
                        )
                    )
                    seen.add(skill_id)
            except Exception as e:
                logger.warning("Registry search failed: %s", e)

        # Local: simple keyword matching — insert before remote so local
        # skills are not dropped when the remote quota is full
        query_lower = query.lower()
        local_matches: list[SkillMeta] = []
        for s in self.all_unique():
            if s.name in seen:
                continue
            if query_lower in s.name.lower() or query_lower in s.description.lower():
                local_matches.append(s)
                seen.add(s.name)
        results = local_matches + results

        # Group by type and truncate
        commands = [r for r in results if r.type == SkillType.COMPOSITE][:max_commands]
        skills = [r for r in results if r.type == SkillType.ATOMIC][:max_skills]
        return commands + skills

    def fetch_remote_content(self, remote_id: str) -> str | None:
        """Fetch skill content from remote registry API. No caching."""
        if not SKILL_REGISTRY_URL:
            return None
        try:
            encoded_path = quote(remote_id, safe="/")
            resp = httpx.get(
                f"{SKILL_REGISTRY_URL}/skills/{encoded_path}",
                timeout=10,
            )
            resp.raise_for_status()
            return resp.json().get("content")
        except Exception as e:
            logger.warning("Failed to fetch skill '%s': %s", remote_id, e)
            return None

    def download_skill(self, skill_name: str, dest_dir: Path) -> SkillMeta | None:
        """Download skill zip from remote registry and extract to dest_dir.

        The zip is extracted into a subdirectory named after skill_name (with
        '/' replaced by '__' to avoid nested dirs).  Registry zips use
        ``relative_to(skill_dir.parent)`` as arcname, so the top-level entry
        is the bare skill directory name (without org prefix).  After
        extraction we rename it to the flattened skill_name so that
        ``resolve_skill`` can locate it deterministically.

        Does NOT register in _skills to avoid cross-session pollution.
        """
        if not SKILL_REGISTRY_URL:
            return None
        try:
            import io
            import zipfile

            encoded_path = quote(skill_name, safe="/")
            resp = httpx.get(
                f"{SKILL_REGISTRY_URL}/skills/{encoded_path}/download",
                timeout=30,
            )
            resp.raise_for_status()

            # Extract into a temp location first, then move to canonical name
            flat_name = skill_name.replace("/", "__")
            extract_dir = dest_dir / f".tmp_{flat_name}"
            extract_dir.mkdir(parents=True, exist_ok=True)

            with zipfile.ZipFile(io.BytesIO(resp.content)) as zf:
                for member in zf.namelist():
                    target = (extract_dir / member).resolve()
                    if not target.is_relative_to(extract_dir.resolve()):
                        raise ValueError(f"Zip path traversal: {member}")
                zf.extractall(extract_dir)

            # Find SKILL.md or COMMAND.md anywhere under extract_dir
            md_path: Path | None = None
            for md_name in ("SKILL.md", "COMMAND.md"):
                for p in extract_dir.rglob(md_name):
                    md_path = p
                    break
                if md_path:
                    break
            if not md_path:
                logger.warning(
                    "Downloaded skill '%s' has no SKILL.md/COMMAND.md", skill_name
                )
                return None

            # Move the extracted skill directory to canonical location
            import shutil

            skill_root = md_path.parent  # directory containing SKILL.md/COMMAND.md
            canonical_dir = dest_dir / flat_name
            if canonical_dir.exists():
                shutil.rmtree(canonical_dir)
            shutil.move(str(skill_root), str(canonical_dir))
            shutil.rmtree(extract_dir, ignore_errors=True)

            final_md = canonical_dir / md_path.name
            content = final_md.read_text(encoding="utf-8")
            name, description, context = _extract_skill_meta_from_content(
                content, skill_name
            )
            return SkillMeta(
                name=name or skill_name,
                dir_name=flat_name,
                description=description,
                md_path=str(final_md),
                local=False,
                context=context,
            )
        except Exception as e:
            logger.warning("Failed to download skill '%s': %s", skill_name, e)
            return None

    def resolve_skill(self, skill_name: str, dest_dir: Path) -> SkillMeta | None:
        """Copy (local) or download (remote) a skill into dest_dir.

        Returns a SkillMeta with md_path pointing inside dest_dir.
        skill_name may contain '/' (e.g. 'agent_env/IT环境开通'); on disk
        we flatten it to 'agent_env__IT环境开通' to avoid nested dirs.
        """
        flat_name = skill_name.replace("/", "__")
        dest_skill_dir = dest_dir / flat_name
        # Check for cached SKILL.md or COMMAND.md
        for md_name in ("SKILL.md", "COMMAND.md"):
            dest_md = dest_skill_dir / md_name
            if dest_md.exists():
                content = dest_md.read_text(encoding="utf-8")
                name, description, context = _extract_skill_meta_from_content(
                    content, skill_name
                )
                return SkillMeta(
                    name=name or skill_name,
                    dir_name=flat_name,
                    description=description,
                    md_path=str(dest_md),
                    context=context,
                )

        # Local: copy entire skill directory
        if self.has(skill_name) and self._skills_path:
            meta = self.get(skill_name)
            src_dir = self._skills_path / meta.dir_name
            if src_dir.is_dir():
                import shutil

                shutil.copytree(src_dir, dest_skill_dir, dirs_exist_ok=True)
                dest_md_path = dest_skill_dir / Path(meta.md_path).relative_to(src_dir)
                return SkillMeta(
                    name=meta.name,
                    dir_name=flat_name,
                    description=meta.description,
                    md_path=str(dest_md_path),
                )

        # Remote: download from registry
        return self.download_skill(skill_name, dest_dir)


def _parse_frontmatter(text: str) -> dict[str, str]:
    """Parse YAML frontmatter with support for multi-line folded scalars (> and |)."""
    result: dict[str, str] = {}
    current_key: str | None = None
    current_lines: list[str] = []

    for line in text.splitlines():
        key_match = re.match(r"^(\w[\w-]*)\s*:\s*(.*)", line)
        if key_match:
            if current_key is not None:
                result[current_key] = " ".join(current_lines).strip()
            current_key = key_match.group(1)
            value = key_match.group(2).strip()
            if value in (">", "|"):
                current_lines = []
            else:
                current_lines = [value]
        elif current_key is not None and line.strip():
            current_lines.append(line.strip())

    if current_key is not None:
        result[current_key] = " ".join(current_lines).strip()

    return result
