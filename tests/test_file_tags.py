from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.host import file_tags
from blade_agent.host.file_tags import normalize_file_tags, read_file_tags, set_file_tags


def test_normalize_file_tags_deduplicates_and_caps_values() -> None:
    tags = normalize_file_tags([" 报告  初稿 ", "报告 初稿", "", "a" * 30, "extra"])

    assert tags == ["报告 初稿", "a" * 24, "extra"]


def test_normalize_file_tags_accepts_json_array_string() -> None:
    assert normalize_file_tags('["测试", "文档"]') == ["测试", "文档"]


def test_set_and_read_file_tags_roundtrip(tmp_path: Path) -> None:
    target = tmp_path / "report.txt"
    target.write_text("hello", encoding="utf-8")

    set_file_tags(target, ["用户上传"])
    tags = read_file_tags(target)

    if not tags:
        pytest.skip("extended attributes are not supported on this filesystem")
    assert tags == ["用户上传"]


def test_read_file_tags_handles_missing_enodata(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    target = tmp_path / "report.txt"
    target.write_text("hello", encoding="utf-8")
    enoattr = getattr(file_tags.errno, "ENOATTR", 93)
    monkeypatch.delattr(file_tags.errno, "ENODATA", raising=False)
    monkeypatch.setattr(file_tags.errno, "ENOATTR", enoattr, raising=False)
    monkeypatch.setattr(
        file_tags.os,
        "getxattr",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(OSError(enoattr, "no attr")),
        raising=False,
    )

    assert read_file_tags(target) == []
