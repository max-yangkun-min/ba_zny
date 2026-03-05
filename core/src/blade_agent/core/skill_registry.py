"""Discover SKILL.md files and extract skill metadata."""

from __future__ import annotations

import json
import logging
import math
import os
import re
import zipfile
from pathlib import Path
from typing import Optional

import httpx
from pydantic import BaseModel

logger = logging.getLogger(__name__)

# ==================== Embedding config ====================
SILICONFLOW_API_KEY = os.environ.get("SILICONFLOW_API_KEY", "")
SILICONFLOW_EMBEDDING_MODEL = "BAAI/bge-large-zh-v1.5"
SILICONFLOW_EMBEDDING_URL = "https://api.siliconflow.cn/v1/embeddings"

# ==================== ClawhHub config ====================
CLAWHUB_SEARCH_URL = "https://clawhub.ai/api/v1/search"
CLAWHUB_TOKEN = os.environ.get("CLAWHUB_TOKEN", "")
_CLAWHUB_DOWNLOAD_URL = "https://wry-manatee-359.convex.site/api/v1/download"


class SkillMeta(BaseModel):
    """Lightweight skill metadata for planning."""

    name: str
    dir_name: str
    description: str
    md_path: str  # stored as str for Pydantic serialization
    path: str = ""  # relative path like "skills/IT环境开通/SKILL.md"
    local: bool = True  # True=local, False=remote clawhub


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
    """Discovers and caches skills from a skills directory."""

    def __init__(self, skills_path: Path) -> None:
        self._skills_path = skills_path
        self._skills: dict[str, SkillMeta] = {}
        self._body_cache: dict[str, str] = {}
        self._embedding_cache: dict[str, list[float]] = {}
        self._embedding_cache_file = skills_path.parent / ".embedding_cache.json"
        self._clawhub_name_map: dict[str, str] = {}  # display_name -> slug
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
                self._skills[name] = info
                if dir_name != name:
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
                if name not in self._skills:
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

    # ==================== Search ====================

    def search(self, query: str, top_k: int = 10) -> list[SkillMeta]:
        """Embedding semantic search + ClawhHub remote search, fallback to keyword match."""
        all_skills = self.all_unique()
        if not all_skills:
            return []

        # Build text for each skill: name + description
        skill_texts = [f"{s.name}:{s.description[:800]}" for s in all_skills]

        try:
            all_texts = [query] + skill_texts
            all_embeddings = self._get_embeddings(all_texts)

            query_emb = all_embeddings[0]
            skill_embs = all_embeddings[1:]

            scored = []
            for skill, emb in zip(all_skills, skill_embs):
                score = _cosine_similarity(query_emb, emb)
                scored.append((score, skill))

            scored.sort(key=lambda x: x[0], reverse=True)
            local_results = [skill for _, skill in scored[:top_k]]
        except Exception as e:
            logger.warning(
                "Embedding search failed, falling back to keyword match: %s", e
            )
            local_results = self.keyword_search(query)

        # Merge ClawhHub remote results
        remote_results = self._search_clawhub(query, limit=top_k)
        local_names = {s.name for s in local_results}
        for r in remote_results:
            if r.name not in local_names:
                local_results.append(r)
                local_names.add(r.name)

        return local_results

    def keyword_search(self, query: str) -> list[SkillMeta]:
        """Keyword search: split query into tokens and match any token against name + description.

        Each token is matched as a substring. A skill matches if ANY token hits.
        For long CJK tokens (>3 chars), also generate 2-char sliding windows to
        improve recall (e.g. "系统账号开通" -> "系统", "统账", "账号", "号开", "开通").
        Results are sorted by number of matching tokens (descending).
        """
        # Split on whitespace and common Chinese punctuation
        raw_tokens = [t.lower() for t in re.split(r"[\s,，、;；]+", query) if t.strip()]
        if not raw_tokens:
            return []

        # Expand long tokens with 2-char sliding windows for CJK recall
        tokens: list[str] = []
        for t in raw_tokens:
            tokens.append(t)
            if len(t) > 3:
                for i in range(len(t) - 1):
                    bigram = t[i : i + 2]
                    if bigram not in tokens:
                        tokens.append(bigram)

        scored: list[tuple[int, SkillMeta]] = []
        for s in self.all_unique():
            haystack = f"{s.name} {s.description}".lower()
            hits = sum(1 for t in tokens if t in haystack)
            if hits > 0:
                scored.append((hits, s))

        scored.sort(key=lambda x: x[0], reverse=True)
        return [s for _, s in scored]

    # ==================== Embedding ====================

    def _load_embedding_cache(self) -> None:
        """Load embedding cache from disk."""
        if self._embedding_cache:
            return
        if self._embedding_cache_file.exists():
            try:
                with open(self._embedding_cache_file, "r", encoding="utf-8") as f:
                    self._embedding_cache = json.load(f)
            except Exception:
                self._embedding_cache = {}

    def _save_embedding_cache(self) -> None:
        """Persist embedding cache to disk."""
        try:
            snapshot = dict(self._embedding_cache)
            with open(self._embedding_cache_file, "w", encoding="utf-8") as f:
                json.dump(snapshot, f, ensure_ascii=False)
        except Exception as e:
            logger.warning("Failed to save embedding cache: %s", e)

    def _get_embeddings(self, texts: list[str]) -> list[list[float]]:
        """Call SiliconFlow embedding API, with file-level caching."""
        if not SILICONFLOW_API_KEY:
            raise RuntimeError(
                "SILICONFLOW_API_KEY not set, cannot use embedding search"
            )

        self._load_embedding_cache()

        uncached_texts = [t for t in texts if t not in self._embedding_cache]
        if uncached_texts:
            batch_size = 32
            for i in range(0, len(uncached_texts), batch_size):
                batch = uncached_texts[i : i + batch_size]
                resp = httpx.post(
                    SILICONFLOW_EMBEDDING_URL,
                    headers={
                        "Authorization": f"Bearer {SILICONFLOW_API_KEY}",
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": SILICONFLOW_EMBEDDING_MODEL,
                        "input": batch,
                    },
                    timeout=10,
                )
                resp.raise_for_status()
                data = resp.json()

                embeddings_sorted = sorted(data["data"], key=lambda x: x["index"])
                for txt, emb_item in zip(batch, embeddings_sorted):
                    self._embedding_cache[txt] = emb_item["embedding"]

            self._save_embedding_cache()

        return [self._embedding_cache[t] for t in texts]

    # ==================== ClawhHub ====================

    def _search_clawhub(self, query: str, limit: int = 20) -> list[SkillMeta]:
        """Search skills from ClawhHub remote registry."""
        if not CLAWHUB_TOKEN:
            return []
        try:
            resp = httpx.get(
                CLAWHUB_SEARCH_URL,
                params={"q": query, "limit": limit},
                headers={"Authorization": f"Bearer {CLAWHUB_TOKEN}"},
                timeout=20,
            )
            resp.raise_for_status()
            data = resp.json()

            results = []
            for item in data.get("results", []):
                name = item.get("displayName") or item.get("slug", "")
                description = item.get("summary", "")
                if not name:
                    continue
                slug = item.get("slug", "")
                self._clawhub_name_map[name] = slug
                results.append(
                    SkillMeta(
                        name=name,
                        dir_name=slug,
                        description=description,
                        md_path=str(self._remote_cache_dir / slug / "SKILL.md"),
                        path=f"remote_skills_cache/{slug}/SKILL.md",
                        local=False,
                    )
                )
            return results
        except Exception as e:
            logger.warning("ClawhHub search failed: %s", e)
            return []

    def _make_remote_meta(
        self, skill_name: str, slug: str, description: str
    ) -> SkillMeta:
        """Create and register a remote SkillMeta."""
        md_path = self._remote_cache_dir / slug / "SKILL.md"
        meta = SkillMeta(
            name=skill_name,
            dir_name=slug,
            description=description,
            md_path=str(md_path),
            path=f"remote_skills_cache/{slug}/SKILL.md",
            local=False,
        )
        self._skills[skill_name] = meta
        return meta

    def _description_from_cache(self, slug: str) -> str:
        """Read description from cached SKILL.md if it exists."""
        md_path = self._remote_cache_dir / slug / "SKILL.md"
        if not md_path.exists():
            return ""
        content = md_path.read_text(encoding="utf-8")
        _, desc = _extract_skill_meta_from_content(content)
        return desc

    def get_skill_from_remote(self, skill_name: str) -> Optional[SkillMeta]:
        """Fetch a skill from ClawhHub by name, download zip and cache locally."""
        if not CLAWHUB_TOKEN:
            return None

        slug = self._clawhub_name_map.get(skill_name, skill_name)

        # Check local cache first
        cache_dir = self._remote_cache_dir / slug
        if cache_dir.exists() and (cache_dir / "SKILL.md").exists():
            description = self._description_from_cache(slug)
            return self._make_remote_meta(skill_name, slug, description)

        try:
            # Search to confirm slug
            resp = httpx.get(
                CLAWHUB_SEARCH_URL,
                params={"q": skill_name, "limit": 5},
                headers={"Authorization": f"Bearer {CLAWHUB_TOKEN}"},
                timeout=10,
            )
            resp.raise_for_status()
            data = resp.json()
            description = ""
            for item in data.get("results", []):
                if (
                    item.get("displayName") == skill_name
                    or item.get("slug") == skill_name
                ):
                    slug = item["slug"]
                    description = item.get("summary", "")
                    break

            # Re-check cache after slug resolution
            cache_dir = self._remote_cache_dir / slug
            if cache_dir.exists() and (cache_dir / "SKILL.md").exists():
                if not description:
                    description = self._description_from_cache(slug)
                return self._make_remote_meta(skill_name, slug, description)

            # Download zip
            download_url = f"{_CLAWHUB_DOWNLOAD_URL}?slug={slug}"
            self._remote_cache_dir.mkdir(parents=True, exist_ok=True)
            zip_path = self._remote_cache_dir / f"{slug}.zip"

            download_resp = httpx.get(download_url, timeout=30, follow_redirects=True)
            download_resp.raise_for_status()
            zip_path.write_bytes(download_resp.content)

            with zipfile.ZipFile(zip_path, "r") as zf:
                zf.extractall(cache_dir)
            zip_path.unlink(missing_ok=True)

            if not description:
                description = self._description_from_cache(slug)

            return self._make_remote_meta(skill_name, slug, description)

        except Exception as e:
            logger.warning(
                "Failed to fetch skill '%s' from ClawhHub: %s", skill_name, e
            )
            return None


def _cosine_similarity(a: list[float], b: list[float]) -> float:
    """Compute cosine similarity between two vectors."""
    dot = sum(x * y for x, y in zip(a, b))
    norm_a = math.sqrt(sum(x * x for x in a))
    norm_b = math.sqrt(sum(x * x for x in b))
    if norm_a == 0 or norm_b == 0:
        return 0.0
    return dot / (norm_a * norm_b)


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
