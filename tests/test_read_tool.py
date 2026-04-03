"""Tests for the Read builtin tool."""

import asyncio
from pathlib import Path

import pytest

from blade_agent.core.sandbox import LocalSandboxProvider, Sandbox
from blade_agent.core.executor.tools import (
    _format_lines_with_numbers,
    _is_binary_file,
    _parse_page_range,
    make_builtin_tools,
)


@pytest.fixture
def sandbox(tmp_path: Path) -> Path:
    """Create a sandbox directory with test files."""
    return tmp_path


@pytest.fixture
def sandbox_obj(sandbox: Path) -> Sandbox:
    return Sandbox(LocalSandboxProvider(sandbox))


@pytest.fixture
def tools(sandbox: Path, sandbox_obj: Sandbox):
    """Create builtin tools with a sandbox root."""
    skills_path = sandbox / "skills"
    skills_path.mkdir()
    defs, impls = make_builtin_tools(skills_path, sandbox_obj)
    return impls


def _run(coro):
    return asyncio.get_event_loop().run_until_complete(coro)


# --- _format_lines_with_numbers ---


def test_format_lines_basic():
    lines = ["hello", "world"]
    result = _format_lines_with_numbers(lines, start_line=1)
    assert "     1\thello" in result
    assert "     2\tworld" in result


def test_format_lines_with_offset():
    lines = ["line10", "line11"]
    result = _format_lines_with_numbers(lines, start_line=10)
    assert "    10\tline10" in result
    assert "    11\tline11" in result


def test_format_lines_truncates_long_lines():
    long_line = "x" * 3000
    result = _format_lines_with_numbers([long_line], start_line=1)
    assert "... (truncated)" in result
    # Should not contain the full 3000 chars
    assert len(result) < 3000


# --- _parse_page_range ---


def test_parse_page_range_single():
    assert _parse_page_range("3") == [2]  # 0-based


def test_parse_page_range_range():
    assert _parse_page_range("1-3") == [0, 1, 2]


def test_parse_page_range_mixed():
    assert _parse_page_range("1,3,5-7") == [0, 2, 4, 5, 6]


def test_parse_page_range_with_spaces():
    assert _parse_page_range(" 1 , 3 ") == [0, 2]


def test_parse_page_range_empty_parts():
    assert _parse_page_range("1,,3") == [0, 2]


def test_parse_page_range_invalid_raises():
    with pytest.raises(ValueError):
        _parse_page_range("abc")


def test_parse_page_range_huge_range_raises():
    """Range like '1-100000000' should raise before allocating a massive list."""
    with pytest.raises(ValueError, match="超过单次上限"):
        _parse_page_range("1-100000000")


# --- _is_binary_file ---


def test_is_binary_by_extension(tmp_path: Path):
    f = tmp_path / "test.exe"
    f.write_bytes(b"not actually an exe")
    assert _is_binary_file(f) is True


def test_is_binary_by_null_bytes(tmp_path: Path):
    f = tmp_path / "test.dat2"
    f.write_bytes(b"hello\x00world")
    assert _is_binary_file(f) is True


def test_is_not_binary_text(tmp_path: Path):
    f = tmp_path / "test.txt"
    f.write_text("hello world", encoding="utf-8")
    assert _is_binary_file(f) is False


def test_is_not_binary_utf16_bom(tmp_path: Path):
    f = tmp_path / "test.txt"
    f.write_bytes(b"\xff\xfe" + "hello".encode("utf-16-le"))
    assert _is_binary_file(f) is False


def test_is_not_binary_svg(tmp_path: Path):
    f = tmp_path / "icon.svg"
    f.write_text('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
    assert _is_binary_file(f) is False


# --- read_impl via make_builtin_tools ---


@pytest.mark.asyncio
async def test_read_basic(sandbox: Path, tools: dict):
    f = sandbox / "hello.txt"
    f.write_text("line1\nline2\nline3\n")
    result = await tools["Read"]({"file_path": "hello.txt"}, [])
    assert "line1" in result
    assert "line2" in result
    assert "line3" in result
    assert "[checksum:" in result


@pytest.mark.asyncio
async def test_read_has_line_numbers(sandbox: Path, tools: dict):
    f = sandbox / "numbered.txt"
    f.write_text("alpha\nbeta\ngamma\n")
    result = await tools["Read"]({"file_path": "numbered.txt"}, [])
    assert "\t" in result  # tab between line number and content
    assert "1\talpha" in result
    assert "2\tbeta" in result


@pytest.mark.asyncio
async def test_read_with_offset(sandbox: Path, tools: dict):
    f = sandbox / "lines.txt"
    content = "\n".join(f"line{i}" for i in range(1, 11))
    f.write_text(content)
    result = await tools["Read"]({"file_path": "lines.txt", "offset": 5}, [])
    assert "line5" in result
    assert (
        "line4" not in result.split("[checksum:")[0].split("\t")[0]
    )  # line4 not in line numbers


@pytest.mark.asyncio
async def test_read_with_limit(sandbox: Path, tools: dict):
    f = sandbox / "big.txt"
    content = "\n".join(f"line{i}" for i in range(1, 101))
    f.write_text(content)
    result = await tools["Read"]({"file_path": "big.txt", "limit": 3}, [])
    assert "line1" in result
    assert "line3" in result
    # line4 should not be in the numbered output
    lines_before_checksum = result.split("[checksum:")[0]
    assert "\tline4" not in lines_before_checksum


@pytest.mark.asyncio
async def test_read_with_offset_and_limit(sandbox: Path, tools: dict):
    f = sandbox / "range.txt"
    content = "\n".join(f"line{i}" for i in range(1, 21))
    f.write_text(content)
    result = await tools["Read"](
        {"file_path": "range.txt", "offset": 5, "limit": 3}, []
    )
    assert "line5" in result
    assert "line7" in result
    lines_before_checksum = result.split("[checksum:")[0]
    assert "\tline8" not in lines_before_checksum
    assert "\tline4" not in lines_before_checksum


@pytest.mark.asyncio
async def test_read_truncation_note(sandbox: Path, tools: dict):
    f = sandbox / "long.txt"
    content = "\n".join(f"line{i}" for i in range(1, 3001))
    f.write_text(content)
    result = await tools["Read"]({"file_path": "long.txt"}, [])
    assert "offset" in result  # truncation note mentions offset/limit
    assert "3000" in result  # total line count


@pytest.mark.asyncio
async def test_read_negative_limit_clamped(sandbox: Path, tools: dict):
    f = sandbox / "clamp.txt"
    content = "\n".join(f"line{i}" for i in range(1, 11))
    f.write_text(content)
    result = await tools["Read"]({"file_path": "clamp.txt", "limit": -5}, [])
    # Should clamp to 1, only show 1 line
    lines_before_checksum = result.split("[checksum:")[0]
    numbered_lines = [
        ln for ln in lines_before_checksum.strip().splitlines() if "\t" in ln
    ]
    assert len(numbered_lines) == 1


@pytest.mark.asyncio
async def test_read_zero_limit_clamped(sandbox: Path, tools: dict):
    f = sandbox / "zero.txt"
    f.write_text("hello\nworld\n")
    result = await tools["Read"]({"file_path": "zero.txt", "limit": 0}, [])
    lines_before_checksum = result.split("[checksum:")[0]
    numbered_lines = [
        ln for ln in lines_before_checksum.strip().splitlines() if "\t" in ln
    ]
    assert len(numbered_lines) == 1


@pytest.mark.asyncio
async def test_read_string_offset_coerced(sandbox: Path, tools: dict):
    """LLM may pass offset as string; should be coerced to int."""
    f = sandbox / "coerce.txt"
    content = "\n".join(f"line{i}" for i in range(1, 11))
    f.write_text(content)
    result = await tools["Read"](
        {"file_path": "coerce.txt", "offset": "3", "limit": "2"}, []
    )
    assert "line3" in result
    assert "line4" in result


@pytest.mark.asyncio
async def test_read_float_limit_coerced(sandbox: Path, tools: dict):
    """LLM may pass limit as float; should be coerced to int."""
    f = sandbox / "float.txt"
    f.write_text("\n".join(f"line{i}" for i in range(1, 11)))
    result = await tools["Read"]({"file_path": "float.txt", "limit": 3.7}, [])
    lines_before_checksum = result.split("[checksum:")[0]
    numbered_lines = [
        ln for ln in lines_before_checksum.strip().splitlines() if "\t" in ln
    ]
    assert len(numbered_lines) == 3


@pytest.mark.asyncio
async def test_read_missing_file(sandbox: Path, tools: dict):
    result = await tools["Read"]({"file_path": "nonexistent.txt"}, [])
    assert "文件未找到" in result


@pytest.mark.asyncio
async def test_read_directory(sandbox: Path, tools: dict):
    d = sandbox / "subdir"
    d.mkdir()
    (d / "a.txt").write_text("a")
    result = await tools["Read"]({"file_path": "subdir"}, [])
    assert "目录" in result
    assert "a.txt" in result


@pytest.mark.asyncio
async def test_read_empty_file_path(tools: dict):
    result = await tools["Read"]({"file_path": ""}, [])
    assert "错误" in result


@pytest.mark.asyncio
async def test_read_binary_file(sandbox: Path, tools: dict):
    f = sandbox / "data.bin"
    f.write_bytes(b"\x00\x01\x02\x03")
    result = await tools["Read"]({"file_path": "data.bin"}, [])
    assert "二进制文件" in result


@pytest.mark.asyncio
async def test_read_image_file(sandbox: Path, tools: dict):
    f = sandbox / "photo.png"
    f.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 100)
    result = await tools["Read"]({"file_path": "photo.png"}, [])
    assert "图片文件" in result


@pytest.mark.asyncio
async def test_read_svg_as_text(sandbox: Path, tools: dict):
    f = sandbox / "icon.svg"
    f.write_text('<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>')
    result = await tools["Read"]({"file_path": "icon.svg"}, [])
    assert "<svg" in result
    assert "[checksum:" in result


@pytest.mark.asyncio
async def test_read_long_line_truncated(sandbox: Path, tools: dict):
    f = sandbox / "minified.js"
    f.write_text("x" * 5000)
    result = await tools["Read"]({"file_path": "minified.js"}, [])
    assert "... (truncated)" in result
    assert "[checksum:" in result


@pytest.mark.asyncio
async def test_read_checksum_stable(sandbox: Path, tools: dict):
    """Reading the same file twice should produce the same checksum."""
    f = sandbox / "stable.txt"
    f.write_text("consistent content")
    r1 = await tools["Read"]({"file_path": "stable.txt"}, [])
    r2 = await tools["Read"]({"file_path": "stable.txt"}, [])
    cs1 = r1.split("[checksum: ")[1].split("]")[0]
    cs2 = r2.split("[checksum: ")[1].split("]")[0]
    assert cs1 == cs2


@pytest.mark.asyncio
async def test_read_checksum_same_regardless_of_offset(sandbox: Path, tools: dict):
    """Checksum should be based on full file content, not the displayed slice."""
    f = sandbox / "full.txt"
    f.write_text("\n".join(f"line{i}" for i in range(100)))
    r1 = await tools["Read"]({"file_path": "full.txt"}, [])
    r2 = await tools["Read"]({"file_path": "full.txt", "offset": 50, "limit": 10}, [])
    cs1 = r1.split("[checksum: ")[1].split("]")[0]
    cs2 = r2.split("[checksum: ")[1].split("]")[0]
    assert cs1 == cs2


# --- PDF tests ---


@pytest.mark.asyncio
async def test_read_pdf_basic(sandbox: Path, tools: dict):
    """Read a simple PDF file."""
    try:
        import pymupdf
    except ImportError:
        pytest.skip("pymupdf not installed")

    # Create a simple 1-page PDF
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), "Hello PDF World")
    pdf_path = sandbox / "test.pdf"
    doc.save(str(pdf_path))
    doc.close()

    result = await tools["Read"]({"file_path": "test.pdf"}, [])
    assert "Hello PDF World" in result
    assert "第 1 页" in result


@pytest.mark.asyncio
async def test_read_pdf_with_pages(sandbox: Path, tools: dict):
    """Read specific pages from a PDF."""
    try:
        import pymupdf
    except ImportError:
        pytest.skip("pymupdf not installed")

    doc = pymupdf.open()
    for i in range(3):
        page = doc.new_page()
        page.insert_text((72, 72), f"Page {i + 1} content")
    pdf_path = sandbox / "multi.pdf"
    doc.save(str(pdf_path))
    doc.close()

    result = await tools["Read"]({"file_path": "multi.pdf", "pages": "2"}, [])
    assert "Page 2 content" in result
    assert "Page 1 content" not in result


@pytest.mark.asyncio
async def test_read_large_pdf_requires_pages(sandbox: Path, tools: dict):
    """PDF with >10 pages must specify pages parameter."""
    try:
        import pymupdf
    except ImportError:
        pytest.skip("pymupdf not installed")

    doc = pymupdf.open()
    for _ in range(15):
        doc.new_page()
    pdf_path = sandbox / "large.pdf"
    doc.save(str(pdf_path))
    doc.close()

    result = await tools["Read"]({"file_path": "large.pdf"}, [])
    assert "错误" in result
    assert "pages" in result


@pytest.mark.asyncio
async def test_read_pdf_invalid_pages(sandbox: Path, tools: dict):
    """Invalid pages parameter returns error, not exception."""
    try:
        import pymupdf
    except ImportError:
        pytest.skip("pymupdf not installed")

    doc = pymupdf.open()
    doc.new_page()
    pdf_path = sandbox / "small.pdf"
    doc.save(str(pdf_path))
    doc.close()

    result = await tools["Read"]({"file_path": "small.pdf", "pages": "abc"}, [])
    assert "错误" in result
    assert "格式无效" in result


@pytest.mark.asyncio
async def test_read_pdf_chinese_content(sandbox: Path, tools: dict):
    """PDF with Chinese text should be extracted correctly."""
    try:
        import pymupdf
    except ImportError:
        pytest.skip("pymupdf not installed")

    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), "第一章 简介", fontname="china-s", fontsize=16)
    page.insert_text((72, 110), "这是一段中文测试内容。", fontname="china-s")
    pdf_path = sandbox / "chinese.pdf"
    doc.save(str(pdf_path))
    doc.close()

    result = await tools["Read"]({"file_path": "chinese.pdf"}, [])
    assert "第一章 简介" in result
    assert "中文测试内容" in result


@pytest.mark.asyncio
async def test_read_pdf_multipage_page_range(sandbox: Path, tools: dict):
    """Reading a range like '2-4' from a 5-page PDF."""
    try:
        import pymupdf
    except ImportError:
        pytest.skip("pymupdf not installed")

    doc = pymupdf.open()
    for i in range(5):
        page = doc.new_page()
        page.insert_text((72, 72), f"Content-{i + 1}")
    pdf_path = sandbox / "five_pages.pdf"
    doc.save(str(pdf_path))
    doc.close()

    result = await tools["Read"]({"file_path": "five_pages.pdf", "pages": "2-4"}, [])
    assert "Content-2" in result
    assert "Content-3" in result
    assert "Content-4" in result
    assert "Content-1" not in result
    assert "Content-5" not in result
    assert "共 5 页" in result


@pytest.mark.asyncio
async def test_read_pdf_blank_page(sandbox: Path, tools: dict):
    """Blank PDF page (like a scan without OCR) returns empty or fallback message."""
    try:
        import pymupdf
    except ImportError:
        pytest.skip("pymupdf not installed")

    doc = pymupdf.open()
    doc.new_page()  # no text inserted
    pdf_path = sandbox / "blank.pdf"
    doc.save(str(pdf_path))
    doc.close()

    result = await tools["Read"]({"file_path": "blank.pdf"}, [])
    # Should not crash; the page header should still appear
    assert "第 1 页" in result


@pytest.mark.asyncio
async def test_read_pdf_out_of_range_page(sandbox: Path, tools: dict):
    """Requesting a page beyond the PDF's total pages should not crash."""
    try:
        import pymupdf
    except ImportError:
        pytest.skip("pymupdf not installed")

    doc = pymupdf.open()
    doc.new_page()
    pdf_path = sandbox / "one_page.pdf"
    doc.save(str(pdf_path))
    doc.close()

    result = await tools["Read"]({"file_path": "one_page.pdf", "pages": "5"}, [])
    # Page 5 doesn't exist in a 1-page PDF; should not crash
    assert "错误" not in result or "未提取到" in result


@pytest.mark.asyncio
async def test_read_pdf_rich_text_preserves_content(sandbox: Path, tools: dict):
    """Multi-line rich text PDF preserves all text content."""
    try:
        import pymupdf
    except ImportError:
        pytest.skip("pymupdf not installed")

    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), "Title: Report", fontsize=18)
    page.insert_text((72, 110), "Paragraph one with details.")
    page.insert_text((72, 130), "Paragraph two continues.")
    page.insert_text((72, 170), "Numbers: 42, 3.14, -7.5")
    pdf_path = sandbox / "rich.pdf"
    doc.save(str(pdf_path))
    doc.close()

    result = await tools["Read"]({"file_path": "rich.pdf"}, [])
    assert "Title: Report" in result
    assert "Paragraph one" in result
    assert "Paragraph two" in result
    assert "42, 3.14, -7.5" in result
