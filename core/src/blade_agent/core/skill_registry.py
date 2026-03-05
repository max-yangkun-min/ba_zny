"""Discover SKILL.md files and extract skill metadata."""

from __future__ import annotations

import io
import logging
import os
import re
import tarfile
from pathlib import Path
from typing import Optional
from urllib.parse import quote

import httpx
from pydantic import BaseModel

logger = logging.getLogger(__name__)

# ==================== Skill Registry (npm-style) config ====================
SKILL_REGISTRY_URL = os.environ.get("SKILL_REGISTRY_URL", "http://localhost:4873")


class SkillMeta(BaseModel):
    """Lightweight skill metadata for planning."""

    name: str
    dir_name: str
    description: str
    md_path: str  # stored as str for Pydantic serialization
    path: str = ""  # relative path like "skills/IT环境开通/SKILL.md"
    local: bool = True  # True=local, False=remote registry


def _extract_skill_meta_from_content(
    content: str, fallback_name: str = ""
) -> tuple[str, str]:
    """Extract (name, description) from markdown content with YAML frontmatter."""
    fm_match = re.match(r"^---\n(.*?)\n---\n", content, re.DOTALL)
    if not fm_match:
        return fallback_name, ""
    fm = _parse_frontmatter(fm_match.group(1))
    name = fm.get("name", fallback_name).strip()
    description = fm.get("description", "").strip()
    return name, description


class SkillRegistry:
    """Discovers local skills and delegates search to remote registry."""

    def __init__(self, skills_path: Path) -> None:
        self._skills_path = skills_path
        self._skills: dict[str, SkillMeta] = {}
        self._body_cache: dict[str, str] = {}
        self._remote_cache_dir = skills_path.parent / "remote_skills_cache"
        self._scan()

    def _rel_path(self, md_path: Path, fallback: str) -> str:
        try:
            return str(md_path.relative_to(self._skills_path.parent))
        except ValueError:
            return fallback

    def _scan(self) -> None:
        for md_file in sorted(self._skills_path.rglob("*.md")):
            dir_name = md_file.parent.name
            content = md_file.read_text(encoding="utf-8")

            if md_file.name == "SKILL.md":
                name, description = _extract_skill_meta_from_content(content, dir_name)
                rel_path = self._rel_path(md_file, f"skills/{dir_name}/SKILL.md")
                info = SkillMeta(
                    name=name,
                    dir_name=dir_name,
                    description=description,
                    md_path=str(md_file),
                    path=rel_path,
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
                name, description = _extract_skill_meta_from_content(content)
                if not name:
                    continue
                rel_path = self._rel_path(md_file, f"skills/{dir_name}/{md_file.name}")
                info = SkillMeta(
                    name=name,
                    dir_name=dir_name,
                    description=description,
                    md_path=str(md_file),
                    path=rel_path,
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

    def get_body(self, name: str) -> str:
        """Get body (everything after frontmatter) of a skill's SKILL.md."""
        if name in self._body_cache:
            return self._body_cache[name]
        content = self.get_content(name)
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

    # ==================== Search (delegates to remote registry) ====================

    def search(self, query: str, top_k: int = 10) -> list[SkillMeta]:
        """Search skills via remote registry API."""
        if not SKILL_REGISTRY_URL:
            return []
        try:
            resp = httpx.get(
                f"{SKILL_REGISTRY_URL}/-/v1/search",
                params={"text": query, "size": top_k},
                timeout=20,
            )
            resp.raise_for_status()
            data = resp.json()

            results: list[SkillMeta] = []
            for obj in data.get("objects", []):
                pkg = obj.get("package", {})
                name = pkg.get("name", "")
                description = pkg.get("description", "")
                if not name:
                    continue
                # Prefer local meta if available (has correct md_path)
                if name in self._skills:
                    results.append(self._skills[name])
                else:
                    results.append(
                        SkillMeta(
                            name=name,
                            dir_name=name,
                            description=description,
                            md_path=str(self._remote_cache_dir / name / "SKILL.md"),
                            path=f"remote_skills_cache/{name}/SKILL.md",
                            local=False,
                        )
                    )
            return results
        except Exception as e:
            logger.warning(
                "Registry search failed, falling back to local skills: %s", e
            )
            return self.all_unique()[:top_k]

    # ==================== Remote skill download ====================

    def _make_remote_meta(self, name: str, description: str) -> SkillMeta:
        """Create and register a remote SkillMeta."""
        md_path = self._remote_cache_dir / name / "SKILL.md"
        meta = SkillMeta(
            name=name,
            dir_name=name,
            description=description,
            md_path=str(md_path),
            path=f"remote_skills_cache/{name}/SKILL.md",
            local=False,
        )
        self._skills[name] = meta
        return meta

    def _description_from_cache(self, name: str) -> str:
        """Read description from cached SKILL.md if it exists."""
        md_path = self._remote_cache_dir / name / "SKILL.md"
        if not md_path.exists():
            return ""
        content = md_path.read_text(encoding="utf-8")
        _, desc = _extract_skill_meta_from_content(content)
        return desc

    def get_skill_from_remote(self, skill_name: str) -> Optional[SkillMeta]:
        """Fetch a skill from remote registry by name, download tarball and cache locally."""
        if not SKILL_REGISTRY_URL:
            return None

        # Check local cache first
        cache_dir = self._remote_cache_dir / skill_name
        if cache_dir.exists() and (cache_dir / "SKILL.md").exists():
            description = self._description_from_cache(skill_name)
            return self._make_remote_meta(skill_name, description)

        try:
            # GET /{package}/latest (URL-encode for scoped names like @scope/skill)
            encoded_name = quote(skill_name, safe="")
            resp = httpx.get(
                f"{SKILL_REGISTRY_URL}/{encoded_name}/latest",
                timeout=10,
            )
            resp.raise_for_status()
            data = resp.json()
            description = data.get("description", "")

            # If response contains skill_md directly, write it to cache
            skill_md = data.get("skill_md")
            if skill_md:
                self._remote_cache_dir.mkdir(parents=True, exist_ok=True)
                cache_dir.mkdir(parents=True, exist_ok=True)
                (cache_dir / "SKILL.md").write_text(skill_md, encoding="utf-8")
                return self._make_remote_meta(skill_name, description)

            # Otherwise download tarball
            tarball_url = data.get("dist", {}).get("tarball", "")
            if not tarball_url:
                return None

            if tarball_url.startswith("/"):
                tarball_url = f"{SKILL_REGISTRY_URL}{tarball_url}"

            self._remote_cache_dir.mkdir(parents=True, exist_ok=True)
            tgz_resp = httpx.get(tarball_url, timeout=30, follow_redirects=True)
            tgz_resp.raise_for_status()

            buf = io.BytesIO(tgz_resp.content)
            with tarfile.open(fileobj=buf, mode="r:gz") as tar:
                tar.extractall(cache_dir, filter="data")

            # tarball extracts to {package}/ or package/ subdir, flatten if needed
            for candidate in (cache_dir / skill_name, cache_dir / "package"):
                if candidate.is_dir() and (candidate / "SKILL.md").exists():
                    for f in candidate.iterdir():
                        f.rename(cache_dir / f.name)
                    candidate.rmdir()
                    break

            if not description:
                description = self._description_from_cache(skill_name)

            return self._make_remote_meta(skill_name, description)

        except Exception as e:
            logger.warning(
                "Failed to fetch skill '%s' from registry: %s", skill_name, e
            )
            return None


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
