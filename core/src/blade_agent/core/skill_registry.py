"""Discover SKILL.md files and extract skill metadata."""

from __future__ import annotations

import logging
import os
import re
from pathlib import Path
from urllib.parse import quote

import httpx
from pydantic import BaseModel

logger = logging.getLogger(__name__)

# ==================== Skill Registry config ====================
SKILL_REGISTRY_URL = os.environ.get("SKILL_REGISTRY_URL", "http://localhost:8765")


class SkillMeta(BaseModel):
    """Lightweight skill metadata for planning."""

    name: str
    dir_name: str
    description: str
    md_path: str = ""  # absolute path to SKILL.md on disk (empty for remote-only)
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

    def __init__(self, skills_path: Path | None = None) -> None:
        self._skills_path = skills_path
        self._skills: dict[str, SkillMeta] = {}
        self._body_cache: dict[str, str] = {}
        if skills_path:
            self._scan()

    def _scan(self) -> None:
        assert self._skills_path is not None
        for md_file in sorted(self._skills_path.rglob("*.md")):
            dir_name = md_file.parent.name
            content = md_file.read_text(encoding="utf-8")

            if md_file.name == "SKILL.md":
                name, description = _extract_skill_meta_from_content(content, dir_name)
                info = SkillMeta(
                    name=name,
                    dir_name=dir_name,
                    description=description,
                    md_path=str(md_file),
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
                info = SkillMeta(
                    name=name,
                    dir_name=dir_name,
                    description=description,
                    md_path=str(md_file),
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

    # ==================== Remote registry API ====================

    def search(self, query: str, top_k: int = 10) -> list[SkillMeta]:
        """Search skills via remote registry API. No side effects on _skills."""
        if not SKILL_REGISTRY_URL:
            return []
        try:
            resp = httpx.get(
                f"{SKILL_REGISTRY_URL}/skills/search",
                params={"q": query, "limit": top_k},
                timeout=20,
            )
            resp.raise_for_status()
            data = resp.json()

            results: list[SkillMeta] = []
            for item in data.get("results", []):
                name = item.get("name", "")
                description = item.get("description", "")
                if not name:
                    continue
                # Prefer local meta if available
                if name in self._skills:
                    results.append(self._skills[name])
                else:
                    results.append(
                        SkillMeta(
                            name=name,
                            dir_name=name,
                            description=description,
                            md_path="",
                            local=False,
                        )
                    )
            return results
        except Exception as e:
            logger.warning(
                "Registry search failed, falling back to local skills: %s", e
            )
            return self.all_unique()[:top_k]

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
        """Download skill from remote registry and save to dest_dir.

        Writes to dest_dir/{name}/SKILL.md. Does NOT register in _skills
        to avoid cross-session pollution.
        """
        if not SKILL_REGISTRY_URL:
            return None
        try:
            encoded_path = quote(skill_name, safe="/")
            resp = httpx.get(
                f"{SKILL_REGISTRY_URL}/skills/{encoded_path}",
                timeout=10,
            )
            resp.raise_for_status()
            data = resp.json()
            name = data.get("name", skill_name.rsplit("/", 1)[-1])
            description = data.get("description", "")
            content = data.get("content", "")

            if not content:
                logger.warning("Skill '%s' has no content", skill_name)
                return None

            # scoped name like @org/reviewer naturally creates nested dirs
            skill_dir = dest_dir / name
            skill_dir.mkdir(parents=True, exist_ok=True)
            md_path = skill_dir / "SKILL.md"
            md_path.write_text(content, encoding="utf-8")

            return SkillMeta(
                name=name,
                dir_name=name,
                description=description,
                md_path=str(md_path),
                local=False,
            )
        except Exception as e:
            logger.warning("Failed to download skill '%s': %s", skill_name, e)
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
