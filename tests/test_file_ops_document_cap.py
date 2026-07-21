from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.core.protocols.execution import ExecuteResult
from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.tool_host import FileToolProvider
from blade_agent.host.tool_host import file_ops as file_ops_module


class FakeFileSystem:
    def __init__(self, workspace_root: Path) -> None:
        self.workspace_root = str(workspace_root)
        self._host_root = workspace_root

    async def read_file_bytes(self, path: str) -> bytes:
        # path is a sandbox path like /root/智能助手工作空间/.../file.pdf
        # Map back to host by extracting the filename and reading from workspace
        filename = Path(path).name
        return (self._host_root / filename).read_bytes()


class FakeCommandRunner:
    def __init__(
        self,
        detected_type: str,
        *,
        office_outline: str = 'File: sales.xlsx\n└── "Sales" (2 rows × 2 cols)',
        office_text: str = (
            "=== Sheet: Sales ===\n"
            "[/Sales/row[1]] A1=region\tB1=amount\n"
            "[/Sales/row[2]] A2=East\tB2=10"
        ),
        office_exit_code: int = 0,
    ) -> None:
        self.detected_type = detected_type
        self.office_outline = office_outline
        self.office_text = office_text
        self.office_exit_code = office_exit_code
        self.commands: list[str] = []
        self.timeouts: list[float] = []

    async def run_command(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env: object = None,
    ) -> ExecuteResult:
        del cwd, env
        self.commands.append(command)
        self.timeouts.append(timeout)
        if "officecli view" in command:
            output = self.office_outline if command.endswith(" outline") else self.office_text
            return ExecuteResult(output=output, exit_code=self.office_exit_code)
        return ExecuteResult(output="unexpected command", exit_code=1)


def _context(tmp_path: Path) -> ToolCallContext:
    return ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=str(tmp_path),
    )


@pytest.mark.asyncio
async def test_read_document_applies_internal_line_cap(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = FileToolProvider(FakeFileSystem(tmp_path))
    target = tmp_path / "report.pdf"
    target.write_bytes(b"%PDF-1.4")

    lines = [f"line {index}" for index in range(1, 2501)]

    def _fake_read_document(path: Path, *, pages: str | None = None) -> tuple[str, dict[str, str]]:
        assert path.suffix == ".pdf"
        assert pages == "1-20"
        return (
            "\n".join(lines),
            {"parser": "light", "document_kind": "pdf"},
        )

    monkeypatch.setattr(file_ops_module, "read_document", _fake_read_document)

    result = await provider.call_tool(
        "Read",
        {"file_path": "report.pdf", "pages": "1-20"},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert "line 1" in result.output
    assert "line 2000" in result.output
    assert "line 2001" not in result.output
    assert "文件共 2500 行" in result.output
    assert "第 1-2000 行" in result.output
    assert "offset 读取后续文本" in result.output
    assert result.metadata is not None
    assert result.metadata["total_lines"] == 2500


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("filename", "document_kind"),
    [("report.pdf", "pdf")],
)
async def test_default_read_large_pdf_returns_native_cli_guidance(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    filename: str,
    document_kind: str,
) -> None:
    runner = FakeCommandRunner(document_kind)
    provider = FileToolProvider(
        FakeFileSystem(tmp_path),
        command_runner=runner,  # type: ignore[arg-type]
    )
    target = tmp_path / filename
    target.write_bytes(b"document")
    content = "\n".join(f"line {index} {'x' * 100}" for index in range(200))

    monkeypatch.setattr(
        file_ops_module,
        "read_document",
        lambda path, *, pages=None: (
            content,
            {"parser": "light", "document_kind": document_kind},
        ),
    )

    result = await provider.call_tool(
        "Read",
        {"description": "读取文档", "file_path": filename},
        context=_context(tmp_path),
    )

    assert not result.is_error
    assert "有限样例" in result.output
    assert "pdfinfo" in result.output
    assert "pdftotext" in result.output
    assert "rg" in result.output
    assert "line 199" not in result.output
    assert runner.commands == []


@pytest.mark.asyncio
async def test_default_read_large_excel_returns_officecli_and_duckdb_guidance(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    runner = FakeCommandRunner(
        "excel",
        office_outline='File: sales.xlsx\n└── "Sales" (5000 rows × 8 cols)',
        office_text=(
            "=== Sheet: Sales ===\n[/Sales/row[1]] A1=region\tB1=amount\n"
            "... (showed 200 rows, 5000 total in sheet, use --start/--end to view more)"
        ),
    )
    provider = FileToolProvider(
        FakeFileSystem(tmp_path),
        command_runner=runner,  # type: ignore[arg-type]
    )
    (tmp_path / "sales.xlsx").write_bytes(b"document")
    monkeypatch.setattr(file_ops_module, "read_document", lambda *args, **kwargs: pytest.fail())

    result = await provider.call_tool(
        "Read",
        {"description": "读取销售表", "file_path": "sales.xlsx"},
        context=_context(tmp_path),
    )

    assert not result.is_error
    assert "5000 rows" in result.output
    assert "officecli view" in result.output
    assert "officecli query" in result.output
    assert "read_xlsx" in result.output
    assert "只有在需要大量行聚合" in result.output
    assert len(runner.commands) == 2
    assert all("officecli view" in command for command in runner.commands)


@pytest.mark.asyncio
async def test_default_read_small_excel_returns_complete_content(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    runner = FakeCommandRunner("excel")
    provider = FileToolProvider(
        FakeFileSystem(tmp_path),
        command_runner=runner,  # type: ignore[arg-type]
    )
    (tmp_path / "sales.xlsx").write_bytes(b"document")
    monkeypatch.setattr(file_ops_module, "read_document", lambda *args, **kwargs: pytest.fail())

    result = await provider.call_tool(
        "Read",
        {"description": "读取销售表", "file_path": "sales.xlsx"},
        context=_context(tmp_path),
    )

    assert not result.is_error
    assert "A2=East" in result.output
    assert "完整内容" in result.output
    assert "blade file query" not in result.output
    assert result.metadata is not None
    assert result.metadata["complete"] is True
    assert result.metadata["parser"] == "officecli"
    assert len(runner.commands) == 2


@pytest.mark.asyncio
async def test_default_read_excel_falls_back_when_old_sandbox_lacks_officecli(
    tmp_path: Path,
) -> None:
    runner = FakeCommandRunner("excel", office_exit_code=127)
    provider = FileToolProvider(
        FakeFileSystem(tmp_path),
        command_runner=runner,  # type: ignore[arg-type]
    )
    (tmp_path / "sales.xlsx").write_bytes(b"document")

    result = await provider.call_tool(
        "Read",
        {"description": "读取销售表", "file_path": "sales.xlsx"},
        context=_context(tmp_path),
    )

    assert not result.is_error
    assert "旧镜像" in result.output
    assert "openpyxl" in result.output
    assert result.metadata is not None
    assert result.metadata["officecli_available"] is False
    assert len(runner.commands) == 1


@pytest.mark.asyncio
async def test_default_read_scanned_pdf_returns_inspect_instead_of_images(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    runner = FakeCommandRunner("pdf")
    provider = FileToolProvider(
        FakeFileSystem(tmp_path),
        command_runner=runner,  # type: ignore[arg-type]
    )
    target = tmp_path / "scan.pdf"
    target.write_bytes(b"%PDF-1.4")
    monkeypatch.setattr(
        file_ops_module,
        "read_document",
        lambda path, *, pages=None: (
            "--- Page 1 / 2 ---\n\n--- Page 2 / 2 ---",
            {"parser": "light", "document_kind": "pdf"},
        ),
    )
    monkeypatch.setattr(
        file_ops_module,
        "render_pdf_pages_as_data_urls",
        lambda *args, **kwargs: pytest.fail("default Read must not render PDF pages"),
    )

    result = await provider.call_tool(
        "Read",
        {"description": "读取扫描件", "file_path": "scan.pdf"},
        context=_context(tmp_path),
    )

    assert not result.is_error
    assert "pdfinfo" in result.output
    assert "pages 参数" in result.output
    assert result.extra_content is None
    assert runner.commands == []


def test_document_output_hard_limit_includes_truncation_note() -> None:
    output = file_ops_module._bound_document_output("中" * 100_000)

    assert len(output.encode("utf-8")) <= file_ops_module._DOCUMENT_OUTPUT_MAX_BYTES
    assert "已截断" in output


def test_office_guidance_allows_python_fallback_without_officecli() -> None:
    result = file_ops_module._office_cli_guidance(
        "sales.xlsx",
        document_kind="xlsx",
        officecli_available=False,
    )

    assert "旧镜像" in result.output
    assert "Python" in result.output
    assert "openpyxl" in result.output
    assert result.metadata is not None
    assert result.metadata["officecli_available"] is False


def test_excel_guidance_renders_officecli_and_duckdb_examples() -> None:
    result = file_ops_module._office_cli_guidance(
        "reports/sales.xlsx",
        document_kind="xlsx",
        outline='File: sales.xlsx\n└── "销售明细" (100 rows × 2 cols)',
        preview="=== Sheet: 销售明细 ===\nA1=region\tB1=amount",
    )

    assert "销售明细" in result.output
    assert "officecli view" in result.output
    assert "officecli get" in result.output
    assert "officecli query" in result.output
    assert "officecli view reports/sales.xlsx issues" in result.output
    assert "duckdb -init" in result.output
    assert "read_xlsx" in result.output


@pytest.mark.asyncio
@pytest.mark.parametrize("filename", ["contract.docx", "slides.pptx"])
async def test_small_office_document_returns_complete_officecli_content(
    tmp_path: Path,
    filename: str,
) -> None:
    runner = FakeCommandRunner(
        Path(filename).suffix,
        office_outline=f"File: {filename}\n└── section 1",
        office_text="标题\n正文",
    )
    provider = FileToolProvider(
        FakeFileSystem(tmp_path),
        command_runner=runner,  # type: ignore[arg-type]
    )
    (tmp_path / filename).write_bytes(b"document")

    result = await provider.call_tool(
        "Read",
        {"description": "读取 Office 文档", "file_path": filename},
        context=_context(tmp_path),
    )

    assert "section 1" in result.output
    assert "正文" in result.output
    assert result.metadata is not None
    assert result.metadata["parser"] == "officecli"
    assert result.metadata["complete"] is True
    assert len(runner.commands) == 2
    assert all("officecli view" in command for command in runner.commands)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("filename", "expected_query"),
    [("contract.docx", "/body"), ("slides.pptx", "/slide[1]")],
)
async def test_large_word_and_powerpoint_return_officecli_guidance(
    tmp_path: Path,
    filename: str,
    expected_query: str,
) -> None:
    runner = FakeCommandRunner(
        Path(filename).suffix,
        office_outline=f"File: {filename}\n└── 500 sections",
        office_text="标题\n... (showed 200 rows, 500 total, use --start/--end to view more)",
    )
    provider = FileToolProvider(
        FakeFileSystem(tmp_path),
        command_runner=runner,  # type: ignore[arg-type]
    )
    (tmp_path / filename).write_bytes(b"document")

    result = await provider.call_tool(
        "Read",
        {"description": "读取大型 Office 文档", "file_path": filename},
        context=_context(tmp_path),
    )

    assert "500 sections" in result.output
    assert expected_query in result.output
    assert "officecli query" in result.output
    assert "DuckDB" not in result.output
    assert result.metadata is not None
    assert result.metadata["complete"] is False
