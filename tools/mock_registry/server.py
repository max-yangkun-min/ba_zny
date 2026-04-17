"""Mock Skill Registry Server - npm-style API.

Endpoints:
  GET /-/v1/search?text=<query>&size=<size>&from=<from>
  GET /{package}
  GET /{package}/{version}
  GET /{package}/latest

Run:
  SKILLS_DIR=/path/to/skills uvicorn tools.mock_registry.server:app --port 8010
"""

from __future__ import annotations

import io
import logging
import os
import re
import tarfile
import time
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import Response
from rank_bm25 import BM25Okapi

logger = logging.getLogger(__name__)

app = FastAPI(title="Mock Skill Registry")

# ---------------------------------------------------------------------------
# CJK bigram tokenizer
# ---------------------------------------------------------------------------

_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_NON_CJK_WORD_RE = re.compile(r"[a-zA-Z0-9]+")


def tokenize(text: str) -> list[str]:
    """Split text into searchable tokens.

    - CJK characters: sliding bigrams (e.g. "系统账号" -> ["系统", "统账", "账号"])
    - Non-CJK words: lowercased whole words (e.g. "CI/CD" -> ["ci", "cd"])
    """
    tokens: list[str] = []
    # Extract CJK bigrams
    cjk_chars = _CJK_RE.findall(text)
    for i in range(len(cjk_chars) - 1):
        tokens.append(cjk_chars[i] + cjk_chars[i + 1])
    # Also keep individual CJK chars for single-char queries
    tokens.extend(cjk_chars)
    # Extract non-CJK words
    tokens.extend(w.lower() for w in _NON_CJK_WORD_RE.findall(text))
    return tokens


# ---------------------------------------------------------------------------
# Skill data & BM25 index
# ---------------------------------------------------------------------------

_SKILLS: dict[str, dict[str, Any]] = {}
_BM25: BM25Okapi | None = None
_SKILL_NAMES: list[str] = []  # parallel to BM25 corpus


def _parse_frontmatter(text: str) -> dict[str, str]:
    """Minimal YAML frontmatter parser (key: value, supports > and | folded)."""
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
            current_lines = [] if value in (">", "|") else [value]
        elif current_key is not None and line.strip():
            current_lines.append(line.strip())
    if current_key is not None:
        result[current_key] = " ".join(current_lines).strip()
    return result


def _load_skills_from_dir(skills_dir: Path) -> None:
    """Scan a skills directory and populate _SKILLS, then build BM25 index."""
    global _BM25, _SKILL_NAMES

    if not skills_dir.is_dir():
        logger.warning("Skills directory not found: %s", skills_dir)
        return

    for skill_md in sorted(skills_dir.glob("*/SKILL.md")):
        dir_name = skill_md.parent.name
        content = skill_md.read_text(encoding="utf-8")

        fm_match = re.match(r"^---\n(.*?)\n---\n", content, re.DOTALL)
        if fm_match:
            fm = _parse_frontmatter(fm_match.group(1))
            name = fm.get("name", dir_name).strip()
            description = fm.get("description", "").strip()
        else:
            name = dir_name
            description = ""

        _SKILLS[name] = {
            "description": description,
            "versions": {"1.0.0": {"skill_md": content}},
            "dist-tags": {"latest": "1.0.0"},
        }

    # Build BM25 index
    corpus: list[list[str]] = []
    _SKILL_NAMES = []
    for name, pkg in _SKILLS.items():
        doc_text = f"{name} {pkg['description']}"
        corpus.append(tokenize(doc_text))
        _SKILL_NAMES.append(name)

    if corpus:
        _BM25 = BM25Okapi(corpus)

    logger.info("Loaded %d skills from %s, BM25 index built", len(_SKILLS), skills_dir)


# Load on startup
_skills_dir = Path(os.environ.get("SKILLS_DIR", "agent_env/skills"))
_load_skills_from_dir(_skills_dir)


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())


# ---------------------------------------------------------------------------
# Search
# ---------------------------------------------------------------------------


@app.get("/-/v1/search")
def search(
    text: str = Query("", description="search query"),
    size: int = Query(20, ge=1, le=250),
    from_: int = Query(0, ge=0, alias="from"),
) -> dict:
    """Search packages using BM25 ranking."""
    if not text or _BM25 is None:
        # No query: return all (paginated)
        all_names = list(_SKILLS.keys())[from_ : from_ + size]
        objects = []
        for name in all_names:
            pkg = _SKILLS[name]
            objects.append(_make_search_object(name, pkg, 0.5))
        return {"objects": objects, "total": len(_SKILLS), "time": _now_iso()}

    query_tokens = tokenize(text)
    scores = _BM25.get_scores(query_tokens)

    # Pair scores with skill names, filter zero scores, sort desc
    scored = [(scores[i], _SKILL_NAMES[i]) for i in range(len(_SKILL_NAMES)) if scores[i] > 0]
    scored.sort(key=lambda x: x[0], reverse=True)

    page = scored[from_ : from_ + size]
    max_score = scored[0][0] if scored else 1.0

    objects = []
    for score, name in page:
        pkg = _SKILLS[name]
        objects.append(_make_search_object(name, pkg, round(score / max_score, 4)))

    return {"objects": objects, "total": len(scored), "time": _now_iso()}


def _make_search_object(name: str, pkg: dict, score: float) -> dict:
    return {
        "package": {
            "name": name,
            "version": pkg["dist-tags"]["latest"],
            "description": pkg["description"],
            "date": _now_iso(),
        },
        "score": {"final": score},
    }


# ---------------------------------------------------------------------------
# Package metadata
# ---------------------------------------------------------------------------


def _build_version_info(name: str, version: str, pkg: dict) -> dict:
    ver_data = pkg["versions"][version]
    return {
        "name": name,
        "version": version,
        "description": pkg["description"],
        "dist": {
            "tarball": f"/{name}/-/{name}-{version}.tgz",
        },
        "skill_md": ver_data["skill_md"],
    }


@app.get("/{package}")
def get_package(package: str) -> dict:
    """Get full package info (all versions)."""
    if package.startswith("-"):
        raise HTTPException(404, "Not found")
    pkg = _SKILLS.get(package)
    if not pkg:
        raise HTTPException(404, f"Package '{package}' not found")

    versions = {}
    for ver in pkg["versions"]:
        versions[ver] = _build_version_info(package, ver, pkg)

    return {
        "name": package,
        "description": pkg["description"],
        "dist-tags": pkg["dist-tags"],
        "versions": versions,
        "time": {ver: _now_iso() for ver in pkg["versions"]},
    }


@app.get("/{package}/latest")
def get_package_latest(package: str) -> dict:
    """Get latest version info."""
    pkg = _SKILLS.get(package)
    if not pkg:
        raise HTTPException(404, f"Package '{package}' not found")
    latest = pkg["dist-tags"]["latest"]
    return _build_version_info(package, latest, pkg)


@app.get("/{package}/{version}")
def get_package_version(package: str, version: str) -> dict:
    """Get specific version info."""
    pkg = _SKILLS.get(package)
    if not pkg:
        raise HTTPException(404, f"Package '{package}' not found")
    if version not in pkg["versions"]:
        raise HTTPException(404, f"Version '{version}' not found for '{package}'")
    return _build_version_info(package, version, pkg)


# ---------------------------------------------------------------------------
# Tarball download
# ---------------------------------------------------------------------------


@app.get("/{package}/-/{tarball_name}")
def download_tarball(package: str, tarball_name: str) -> Response:
    """Download skill package as .tgz (contains SKILL.md)."""
    pkg = _SKILLS.get(package)
    if not pkg:
        raise HTTPException(404, f"Package '{package}' not found")

    expected_prefix = f"{package}-"
    if not tarball_name.startswith(expected_prefix) or not tarball_name.endswith(".tgz"):
        raise HTTPException(400, "Invalid tarball name")
    version = tarball_name[len(expected_prefix) : -len(".tgz")]

    if version not in pkg["versions"]:
        raise HTTPException(404, f"Version '{version}' not found")

    skill_md_content = pkg["versions"][version]["skill_md"]

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        data = skill_md_content.encode("utf-8")
        info = tarfile.TarInfo(name=f"{package}/SKILL.md")
        info.size = len(data)
        tar.addfile(info, io.BytesIO(data))
    buf.seek(0)

    return Response(
        content=buf.read(),
        media_type="application/gzip",
        headers={"Content-Disposition": f'attachment; filename="{tarball_name}"'},
    )
