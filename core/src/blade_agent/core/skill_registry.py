"""Discover SKILL.md files and extract skill metadata."""

from __future__ import annotations

import logging
import os
import re
from pathlib import Path
from urllib.parse import quote

import httpx
from pydantic import BaseModel
import yaml

from .config import get_ssl_verify

logger = logging.getLogger(__name__)

# ==================== Skill Registry config ====================
SKILL_REGISTRY_URL = os.environ.get("SKILL_REGISTRY_URL", "http://localhost:8765")
_DISK_SEP = "____"


def canonical_to_disk(canonical_id: str) -> str:
    return canonical_id.replace("/", _DISK_SEP, 1)


def disk_to_canonical(dir_name: str) -> str:
    """Only convert the unambiguous four-underscore disk separator."""
    if _DISK_SEP in dir_name:
        return dir_name.replace(_DISK_SEP, "/", 1)
    return dir_name


class SkillMeta(BaseModel):
    """Lightweight skill metadata for planning."""

    skill_id: str = ""
    name: str
    dir_name: str
    description: str
    md_path: str = ""  # absolute path to SKILL.md on disk (empty for remote-only)
    local: bool = True  # True=local, False=remote registry
    sandbox_type: str = "default"
    agent: str = ""

def _extract_skill_attrs_from_content(
    content: str, fallback_name: str = "",
) -> tuple[str, str, str, str]:
    """Extract (name, description, sandbox_type, agent) from markdown frontmatter."""
    fm_match = re.match(r"^---\n(.*?)\n---\n", content, re.DOTALL)
    if not fm_match:
        return fallback_name, "", "default", ""
    fm = _parse_frontmatter(fm_match.group(1))
    name = str(fm.get("name", fallback_name)).strip()
    description = str(fm.get("description", "")).strip()
    sandbox_type = str(fm.get("sandbox.type", fm.get("sandbox_type", "default"))).strip() or "default"
    agent = str(fm.get("agent", "")).strip()
    return name, description, sandbox_type, agent


def _extract_skill_meta_from_content(content: str, fallback_name: str = "") -> tuple[str, str]:
    """Extract (name, description) from markdown content with YAML frontmatter."""
    name, description, _, _ = _extract_skill_attrs_from_content(content, fallback_name)
    return name, description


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

        def register(alias: str, info: SkillMeta, *, conflict_label: str) -> None:
            if not alias:
                return
            existing = self._skills.get(alias)
            if existing is not None and id(existing) != id(info):
                logger.warning(
                    "%s conflict: '%s' from %s overwrites %s",
                    conflict_label,
                    alias,
                    md_file,
                    existing.md_path,
                )
            self._skills[alias] = info

        for md_file in sorted(self._skills_path.rglob("*.md")):
            # Versioned layout: <skill_dir>/versions/<ver>/SKILL.md
            # or: commands/<skill_dir>/versions/<ver>/COMMAND.md
            rel = md_file.relative_to(self._skills_path)
            parts = rel.parts
            if "versions" in parts:
                versions_idx = parts.index("versions")
                dir_name = str(Path(*parts[:versions_idx])) if versions_idx > 0 else md_file.parent.name
            elif "commands" in parts:
                # Unversioned: commands/<name>/COMMAND.md → dir_name = commands/<name>
                cmd_idx = parts.index("commands")
                dir_name = str(Path(*parts[cmd_idx : len(parts) - 1]))
            else:
                dir_name = md_file.parent.name
            content = md_file.read_text(encoding="utf-8")

            if md_file.name == "SKILL.md" or md_file.name == "COMMAND.md":
                name, description, sandbox_type, agent = _extract_skill_attrs_from_content(content, dir_name)
                skill_id = disk_to_canonical(dir_name)
                info = SkillMeta(
                    skill_id=skill_id,
                    name=name,
                    dir_name=dir_name,
                    description=description,
                    md_path=str(md_file),
                    sandbox_type=sandbox_type,
                    agent=agent,
                )
                register(skill_id, info, conflict_label="Skill ID")
                register(name, info, conflict_label="Skill name")
                register(dir_name, info, conflict_label="Skill alias")
            else:
                name, description, sandbox_type, agent = _extract_skill_attrs_from_content(content)
                if not name:
                    continue
                skill_id = disk_to_canonical(dir_name)
                info = SkillMeta(
                    skill_id=skill_id,
                    name=name,
                    dir_name=dir_name,
                    description=description,
                    md_path=str(md_file),
                    sandbox_type=sandbox_type,
                    agent=agent,
                )
                if self._resolve_name(name) is not None:
                    logger.warning(
                        "Skill name conflict: '%s' from %s skipped (kept %s)",
                        name,
                        md_file,
                        self.get(name).md_path,
                    )
                else:
                    register(skill_id, info, conflict_label="Skill ID")
                    register(name, info, conflict_label="Skill name")
                    register(dir_name, info, conflict_label="Skill alias")

    @property
    def count(self) -> int:
        return len(set(id(v) for v in self._skills.values()))

    def _resolve_name(self, name: str) -> str | None:
        if name in self._skills:
            return name
        canonical = disk_to_canonical(name)
        if canonical != name and canonical in self._skills:
            return canonical
        disk = canonical_to_disk(name)
        if disk != name and disk in self._skills:
            return disk
        for candidate in self._id_candidates(name):
            if candidate in self._skills:
                return candidate
        return None

    def has(self, name: str) -> bool:
        return self._resolve_name(name) is not None

    def get(self, name: str) -> SkillMeta:
        resolved = self._resolve_name(name)
        if resolved is not None:
            return self._skills[resolved]
        raise KeyError(f"Skill '{name}' not found. Available: {self.names()}")

    def names(self) -> list[str]:
        return [s.skill_id or s.name for s in self.all_unique()]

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
        return [info.name for info in self.all_unique() if info.name != skill_name and f"[[{info.name}]]" in body]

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

    # Default org to try when skill_name has no org prefix
    _DEFAULT_ORG = "default"

    def _id_candidates(self, skill_name: str) -> list[str]:
        """Return candidate IDs to try: original, then with default org prefix."""
        candidates = [skill_name]
        if "/" not in skill_name:
            candidates.append(f"{self._DEFAULT_ORG}/{skill_name}")
        return candidates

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
        self._build_tree_recursive(refs, "", set(), expanded, lines, depth=1, namespace=namespace)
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
            resp = httpx.get(
                f"{SKILL_REGISTRY_URL}/health",
                timeout=3,
                verify=get_ssl_verify(),
            )
            resp.raise_for_status()
            data = resp.json()
            return True, int(data.get("skill_count", 0))
        except Exception:
            return False, 0

    def search(
        self,
        query: str,
        top_k: int = 10,
    ) -> list[SkillMeta]:
        """Search skills, returning top results sorted by relevance.

        Remote results come from the registry API (semantic search).
        Local skills are included if they match the query (simple keyword match).
        """
        seen: set[str] = set()
        results: list[SkillMeta] = []

        # Remote: semantic search (already ranked by relevance)
        if SKILL_REGISTRY_URL:
            try:
                resp = httpx.get(
                    f"{SKILL_REGISTRY_URL}/skills/search",
                    params={"q": query, "limit": top_k + 10},
                    timeout=20,
                    verify=get_ssl_verify(),
                )
                resp.raise_for_status()
                for item in resp.json().get("results", []):
                    skill_id = item.get("id", item.get("name", ""))
                    if not skill_id or skill_id in seen:
                        continue
                    results.append(
                        SkillMeta(
                            skill_id=skill_id,
                            name=skill_id,
                            dir_name=skill_id,
                            description=item.get("description", ""),
                            md_path="",
                            local=False,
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
            local_key = s.skill_id or s.name
            if local_key in seen:
                continue
            if query_lower in s.name.lower() or query_lower in s.description.lower():
                local_matches.append(s)
                seen.add(local_key)
        results = local_matches + results

        return results[:top_k]

    def fetch_remote_content(self, remote_id: str) -> str | None:
        """Fetch skill content from remote registry API. No caching."""
        if not SKILL_REGISTRY_URL:
            return None
        for candidate in self._id_candidates(remote_id):
            try:
                encoded_path = quote(candidate, safe="/")
                resp = httpx.get(
                    f"{SKILL_REGISTRY_URL}/skills/{encoded_path}",
                    timeout=10,
                    verify=get_ssl_verify(),
                )
                resp.raise_for_status()
                return resp.json().get("content")
            except Exception as e:
                logger.debug("fetch_remote_content '%s': %s", candidate, e)
        logger.warning("Failed to fetch skill '%s'", remote_id)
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

            resp = None
            for candidate in self._id_candidates(skill_name):
                try:
                    encoded_path = quote(candidate, safe="/")
                    resp = httpx.get(
                        f"{SKILL_REGISTRY_URL}/skills/{encoded_path}/download",
                        timeout=30,
                        verify=get_ssl_verify(),
                    )
                    resp.raise_for_status()
                    break
                except Exception:
                    resp = None
            if resp is None:
                raise RuntimeError(f"Download failed for all candidates of '{skill_name}'")

            # Extract into a temp location first, then move to canonical name
            flat_name = canonical_to_disk(skill_name)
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
                logger.warning("Downloaded skill '%s' has no SKILL.md/COMMAND.md", skill_name)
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
            name, description, sandbox_type, agent = _extract_skill_attrs_from_content(content, skill_name)
            return SkillMeta(
                skill_id=disk_to_canonical(flat_name),
                name=name or skill_name,
                dir_name=flat_name,
                description=description,
                md_path=str(final_md),
                local=False,
                sandbox_type=sandbox_type,
                agent=agent,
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
        flat_name = canonical_to_disk(skill_name)
        dest_skill_dir = dest_dir / flat_name
        for candidate_dir_name in dict.fromkeys([flat_name, skill_name.replace("/", "__")]):
            dest_skill_dir = dest_dir / candidate_dir_name
            for md_name in ("SKILL.md", "COMMAND.md"):
                dest_md = dest_skill_dir / md_name
                if dest_md.exists():
                    content = dest_md.read_text(encoding="utf-8")
                    name, description, sandbox_type, agent = _extract_skill_attrs_from_content(content, skill_name)
                    return SkillMeta(
                        skill_id=disk_to_canonical(candidate_dir_name),
                        name=name or skill_name,
                        dir_name=candidate_dir_name,
                        description=description,
                        md_path=str(dest_md),
                        sandbox_type=sandbox_type,
                        agent=agent,
                    )

        # Local: copy entire skill directory (always use canonical dest)
        dest_skill_dir = dest_dir / flat_name
        if self.has(skill_name) and self._skills_path:
            meta = self.get(skill_name)
            src_dir = self._skills_path / meta.dir_name
            if src_dir.is_dir():
                import shutil

                shutil.copytree(src_dir, dest_skill_dir, dirs_exist_ok=True)
                dest_md_path = dest_skill_dir / Path(meta.md_path).relative_to(src_dir)
                return SkillMeta(
                    skill_id=meta.skill_id or disk_to_canonical(flat_name),
                    name=meta.name,
                    dir_name=flat_name,
                    description=meta.description,
                    md_path=str(dest_md_path),
                    sandbox_type=meta.sandbox_type,
                    agent=meta.agent,
                )

        # Remote: download from registry
        return self.download_skill(skill_name, dest_dir)


def _parse_frontmatter(text: str) -> dict[str, str]:
    """Parse YAML frontmatter and flatten a small subset of nested fields."""
    try:
        data = yaml.safe_load(text) or {}
    except Exception:
        return {}
    if not isinstance(data, dict):
        return {}

    result: dict[str, str] = {}
    for key, value in data.items():
        if key == "sandbox" and isinstance(value, dict):
            sandbox_type = value.get("type")
            if sandbox_type is not None:
                result["sandbox.type"] = str(sandbox_type)
            continue
        if value is not None:
            result[str(key)] = str(value)
    return result
