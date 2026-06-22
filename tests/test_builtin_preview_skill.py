"""Tests for the built-in 文档预览图 skill (file → page images).

Heavy paths (office via soffice, html via chromium) only run in the sandbox, so
here we exercise the pdf path (host has pymupdf) plus the skill's static shape.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

from blade_agent.host.skills.builtin_source import iter_builtin_skill_dirs

SKILL_NAME = "doc-preview"  # 目录名(技能 ID)用 ASCII；显示名 frontmatter 仍是「文档预览图」


def _skill_dir() -> Path:
    for d in iter_builtin_skill_dirs():
        if d.name == SKILL_NAME:
            return d
    raise AssertionError(f"built-in skill {SKILL_NAME} not found")


def _preview_py() -> Path:
    return _skill_dir() / "preview.py"


def _make_pdf(path: Path, pages: int) -> None:
    import pymupdf

    doc = pymupdf.open()
    try:
        for i in range(pages):
            doc.new_page().insert_text((72, 72), f"page {i + 1}")
        doc.save(str(path))
    finally:
        doc.close()


def _run(args: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(_preview_py()), *map(str, args)],
        capture_output=True,
        text=True,
        timeout=120,
    )


# --------------------------------------------------------------------------- #
# skill packaging
# --------------------------------------------------------------------------- #


def test_skill_md_frontmatter_present() -> None:
    text = (_skill_dir() / "SKILL.md").read_text(encoding="utf-8")
    assert text.startswith("---")
    head = text.split("---", 2)[1]
    assert "blade_builtin: true" in head
    assert "name: 文档预览图" in head
    assert "description:" in head
    # script the SKILL.md tells the agent to run must exist
    assert _preview_py().is_file()


def test_skill_md_references_bundled_script() -> None:
    text = (_skill_dir() / "SKILL.md").read_text(encoding="utf-8")
    assert "preview.py" in text
    assert "--kind" in text


# --------------------------------------------------------------------------- #
# engine (pdf path — no soffice/chromium needed)
# --------------------------------------------------------------------------- #


def test_renders_pdf_pages(tmp_path: Path) -> None:
    pytest.importorskip("pymupdf")
    pdf = tmp_path / "doc.pdf"
    _make_pdf(pdf, 3)
    out = tmp_path / "out"

    proc = _run(["--in", pdf, "--out", out, "--kind", "pdf"])

    assert proc.returncode == 0, proc.stderr
    meta = json.loads(proc.stdout.strip().splitlines()[-1])
    assert meta["total_pages"] == 3 and meta["rendered"] == 3
    assert sorted(p.name for p in out.glob("*.png")) == [
        "page-001.png",
        "page-002.png",
        "page-003.png",
    ]


def test_pages_range_and_max(tmp_path: Path) -> None:
    pytest.importorskip("pymupdf")
    pdf = tmp_path / "doc.pdf"
    _make_pdf(pdf, 6)
    out = tmp_path / "out"

    proc = _run(["--in", pdf, "--out", out, "--kind", "pdf", "--pages", "2-3", "--max-pages", "1"])

    assert proc.returncode == 0, proc.stderr
    meta = json.loads(proc.stdout.strip().splitlines()[-1])
    assert meta["rendered"] == 1 and meta["truncated"] is True


def test_rejects_unsupported_kind(tmp_path: Path) -> None:
    # markdown/code/url/image were intentionally dropped; argparse choices reject them
    proc = _run(["--in", str(tmp_path / "x"), "--out", tmp_path / "o", "--kind", "markdown"])
    assert proc.returncode != 0
    assert "kind" in (proc.stderr + proc.stdout)
