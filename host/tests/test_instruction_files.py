from __future__ import annotations

import os
import shlex
import subprocess
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host.instructions.discovery import (
    INSTRUCTION_CANDIDATE_NAMES,
    PROJECT_ROOT_MARKERS,
    discover_instruction_files,
)
from blade_agent.host.instructions.reader import (
    MAX_INSTRUCTION_FILE_BYTES,
    LocalInstructionFileSystem,
    RuntimeInstructionFileSystem,
    read_instruction_files,
)
from blade_agent.host.instructions.renderer import (
    MAX_AGENT_INSTRUCTIONS_BYTES,
    TRUNCATION_MARKER,
    render_agent_instructions,
)
from blade_agent.host.instructions.types import (
    InstructionDiscoveryConfig,
    SafeFileRead,
)
from blade_agent.host.orchestrator.prompt import PromptBuilder
from blade_agent.host.prompting.types import Absent, Present
from blade_agent.host.sessions import MODES, ModeId


def _config(
    fs: Any,
    *,
    home: Path | None = None,
    solution: Path | None = None,
    role: Path | None = None,
    workspace: Path | None = None,
    cwd: Path | None = None,
    home_visible_root: str = "/runtime/home",
) -> InstructionDiscoveryConfig:
    return InstructionDiscoveryConfig(
        host_file_system=fs,
        workspace_file_system=fs,
        home_root=home,
        solution_root=solution,
        role_root=role,
        workspace_root=workspace,
        workspace_cwd=cwd,
        home_visible_root=home_visible_root,
        solution_template_context={"solution_name": "演示方案"},
        role_template_context={"role_name": "法务"},
    )


def _write(path: Path, content: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


class _ExecutingFakeRuntime:
    def __init__(self) -> None:
        self.calls = 0

    async def run_command(
        self,
        command: str,
        *,
        cwd: str,
        timeout: int,
    ) -> Any:
        self.calls += 1
        completed = subprocess.run(
            shlex.split(command),
            cwd=cwd,
            timeout=timeout,
            check=False,
            capture_output=True,
            text=True,
        )
        return SimpleNamespace(
            exit_code=completed.returncode,
            output=completed.stdout or completed.stderr,
        )


def test_discovers_home_solution_role_and_workspace_levels_in_order(
    tmp_path: Path,
) -> None:
    fs = LocalInstructionFileSystem()
    home = tmp_path / "home"
    solution = tmp_path / "solution"
    role = solution / "roles" / "legal"
    workspace = tmp_path / "workspace"
    nested = workspace / "contracts" / "current"
    (workspace / ".git").mkdir(parents=True)
    _write(home / ".agents" / "AGENTS.md", "HOME")
    _write(solution / "AGENTS.md.j2", "SOLUTION {{ solution_name }}")
    _write(role / "AGENTS.md.j2", "ROLE {{ role_name }}")
    _write(workspace / "AGENTS.md", "WORKSPACE ROOT")
    _write(workspace / "contracts" / "CLAUDE.md", "WORKSPACE CONTRACTS")
    _write(nested / "AGENTS.override.md", "WORKSPACE CURRENT")

    discovered = discover_instruction_files(
        _config(
            fs,
            home=home,
            solution=solution,
            role=role,
            workspace=workspace,
            cwd=nested,
        )
    )
    assert [item.scope for item in discovered.candidates] == [
        "home",
        "solution",
        "solution-role",
        "workspace",
        "workspace",
        "workspace",
    ]
    assert [item.discovered_path.name for item in discovered.candidates] == [
        "AGENTS.md",
        "AGENTS.md.j2",
        "AGENTS.md.j2",
        "AGENTS.md",
        "CLAUDE.md",
        "AGENTS.override.md",
    ]
    assert [item.agent_visible_path for item in discovered.candidates] == [
        "/runtime/home/.agents/AGENTS.md",
        "/runtime/solution/AGENTS.md.j2",
        "/runtime/solution/roles/legal/AGENTS.md.j2",
        "/workspace/AGENTS.md",
        "/workspace/contracts/CLAUDE.md",
        "/workspace/contracts/current/AGENTS.override.md",
    ]

    read = read_instruction_files(discovered.candidates)
    rendered = render_agent_instructions(read)
    assert "SOLUTION 演示方案" in rendered.content
    assert "ROLE 法务" in rendered.content
    positions = [
        rendered.content.index(text)
        for text in (
            "HOME",
            "SOLUTION 演示方案",
            "ROLE 法务",
            "WORKSPACE ROOT",
            "WORKSPACE CONTRACTS",
            "WORKSPACE CURRENT",
        )
    ]
    assert positions == sorted(positions)
    assert len(rendered.diagnostics) == len(discovered.candidates)


def test_workspace_without_git_checks_from_workspace_root_to_cwd(
    tmp_path: Path,
) -> None:
    fs = LocalInstructionFileSystem()
    workspace = tmp_path / "workspace"
    cwd = workspace / "nested"
    _write(workspace / "AGENTS.md", "WORKSPACE ROOT")
    _write(cwd / "CLAUDE.md", "CWD ONLY")

    result = discover_instruction_files(
        _config(fs, workspace=workspace, cwd=cwd)
    )

    assert [item.discovered_path for item in result.candidates] == [
        workspace / "AGENTS.md",
        cwd / "CLAUDE.md",
    ]


@pytest.mark.parametrize(
    ("present", "selected"),
    [
        (
            ("AGENTS.override.md", "AGENTS.md", "CLAUDE.md"),
            "AGENTS.override.md",
        ),
        (("AGENTS.md", "CLAUDE.md"), "AGENTS.md"),
        (("CLAUDE.md",), "CLAUDE.md"),
    ],
)
def test_same_directory_candidate_precedence(
    tmp_path: Path,
    present: tuple[str, ...],
    selected: str,
) -> None:
    fs = LocalInstructionFileSystem()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / ".git").mkdir()
    for name in present:
        _write(workspace / name, name)

    result = discover_instruction_files(
        _config(fs, workspace=workspace, cwd=workspace)
    )

    assert [item.discovered_path.name for item in result.candidates] == [selected]


def test_git_outside_workspace_converges_project_root_to_workspace(tmp_path: Path) -> None:
    class RecordingFileSystem(LocalInstructionFileSystem):
        def __init__(self) -> None:
            super().__init__()
            self.probed: list[Path] = []

        def lexists(self, path: Path) -> bool:
            self.probed.append(path)
            return super().lexists(path)

    fs = RecordingFileSystem()
    outside = tmp_path / "outside-project"
    workspace = outside / "authorized-workspace"
    cwd = workspace / "nested"
    (outside / ".git").mkdir(parents=True)
    _write(workspace / "AGENTS.md", "WORKSPACE")
    _write(workspace / "nested-parent" / "AGENTS.md", "PARENT")
    cwd = workspace / "nested-parent" / "nested"
    _write(cwd / "AGENTS.md", "CWD")

    result = discover_instruction_files(
        _config(fs, workspace=workspace, cwd=cwd)
    )

    assert [item.discovered_path for item in result.candidates] == [
        workspace / "AGENTS.md",
        workspace / "nested-parent" / "AGENTS.md",
        cwd / "AGENTS.md",
    ]
    assert all(path.is_relative_to(workspace) for path in fs.probed)


def test_overall_byte_cap_preserves_earlier_sources_and_marks_truncation(
    tmp_path: Path,
) -> None:
    fs = LocalInstructionFileSystem()
    home = tmp_path / "home"
    solution = tmp_path / "solution"
    _write(home / ".agents" / "AGENTS.md", "HOME-FIRST")
    _write(solution / "AGENTS.md.j2", "LATE-" + ("x" * 2_000))
    discovered = discover_instruction_files(
        _config(fs, home=home, solution=solution)
    )

    rendered = render_agent_instructions(
        read_instruction_files(discovered.candidates),
        max_bytes=420,
    )

    assert len(rendered.content.encode("utf-8")) <= 420
    assert "HOME-FIRST" in rendered.content
    assert TRUNCATION_MARKER in rendered.content
    assert rendered.diagnostics[0].truncated is False
    assert rendered.diagnostics[1].truncated is True


def test_inside_root_symlink_is_allowed_and_keeps_visible_discovery_path(
    tmp_path: Path,
) -> None:
    fs = LocalInstructionFileSystem()
    home = tmp_path / "home"
    target = _write(home / "shared.md", "SHARED")
    link = home / ".agents" / "AGENTS.md"
    link.parent.mkdir(parents=True)
    link.symlink_to(target)
    discovered = discover_instruction_files(_config(fs, home=home))

    read = read_instruction_files(discovered.candidates)

    assert [document.content for document in read.documents] == ["SHARED"]
    assert read.documents[0].agent_visible_path == "/runtime/home/.agents/AGENTS.md"
    assert read.diagnostics[0].resolved_target == str(target.resolve())


@pytest.mark.parametrize(
    ("setup", "reason"),
    [
        ("outside", "out-of-root"),
        ("dangling", "dangling-link"),
        ("loop", "symlink-loop"),
        ("directory", "non-regular-target"),
    ],
)
def test_rejects_unsafe_or_nonregular_symlinks(
    tmp_path: Path,
    setup: str,
    reason: str,
) -> None:
    fs = LocalInstructionFileSystem()
    home = tmp_path / "home"
    agents = home / ".agents"
    agents.mkdir(parents=True)
    link = agents / "AGENTS.md"
    if setup == "outside":
        link.symlink_to(_write(tmp_path / "outside.md", "OUTSIDE"))
    elif setup == "dangling":
        link.symlink_to(home / "missing.md")
    elif setup == "loop":
        other = agents / "loop.md"
        link.symlink_to(other)
        other.symlink_to(link)
    else:
        directory = home / "directory"
        directory.mkdir()
        link.symlink_to(directory, target_is_directory=True)

    discovered = discover_instruction_files(_config(fs, home=home))
    read = read_instruction_files(discovered.candidates)

    assert read.documents == ()
    assert read.diagnostics[0].adopted is False
    assert read.diagnostics[0].rejection_reason == reason


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="FIFO unsupported")
def test_fifo_is_rejected_without_blocking(tmp_path: Path) -> None:
    fs = LocalInstructionFileSystem()
    home = tmp_path / "home"
    fifo = home / ".agents" / "AGENTS.md"
    fifo.parent.mkdir(parents=True)
    os.mkfifo(fifo)

    read = read_instruction_files(
        discover_instruction_files(_config(fs, home=home)).candidates
    )

    assert read.documents == ()
    assert read.diagnostics[0].rejection_reason == "non-regular-target"


def test_duplicate_canonical_target_is_read_once_but_keeps_diagnostics(
    tmp_path: Path,
) -> None:
    fs = LocalInstructionFileSystem()
    workspace = tmp_path / "workspace"
    nested = workspace / "nested"
    (workspace / ".git").mkdir(parents=True)
    target = _write(workspace / "shared.md", "ONCE")
    (workspace / "AGENTS.md").symlink_to(target)
    nested.mkdir()
    (nested / "AGENTS.md").symlink_to(target)
    discovered = discover_instruction_files(
        _config(fs, workspace=workspace, cwd=nested)
    )

    read = read_instruction_files(discovered.candidates)
    rendered = render_agent_instructions(read)

    assert len(read.documents) == 1
    assert rendered.content.count("ONCE") == 1
    assert len(read.diagnostics) == 2
    assert read.diagnostics[0].adopted is True
    assert read.diagnostics[1].rejection_reason == "duplicate-canonical-target"


def test_single_file_over_64_kib_is_truncated_like_legacy_reader(
    tmp_path: Path,
) -> None:
    fs = LocalInstructionFileSystem()
    home = tmp_path / "home"
    _write(home / ".agents" / "AGENTS.md", "x" * (70 * 1024))
    read = read_instruction_files(
        discover_instruction_files(_config(fs, home=home)).candidates
    )

    assert len(read.documents[0].content.encode("utf-8")) == MAX_INSTRUCTION_FILE_BYTES
    assert read.diagnostics[0].adopted is True
    assert read.diagnostics[0].truncated is True


def test_read_failure_becomes_diagnostic_instead_of_raising(tmp_path: Path) -> None:
    class FailingFileSystem(LocalInstructionFileSystem):
        def read_file_no_follow(
            self,
            path: Path,
            *,
            authorized_root: Path,
            max_bytes: int,
        ) -> SafeFileRead:
            del path, authorized_root, max_bytes
            raise PermissionError("denied")

    fs = FailingFileSystem()
    home = tmp_path / "home"
    _write(home / ".agents" / "AGENTS.md", "content")

    read = read_instruction_files(
        discover_instruction_files(_config(fs, home=home)).candidates
    )

    assert read.documents == ()
    assert read.diagnostics[0].rejection_reason == "read-failed"


def test_no_follow_reader_uses_descriptor_relative_open_for_every_component(
    tmp_path: Path,
) -> None:
    calls: list[tuple[Any, int, int | None]] = []

    def spy_open(path: Any, flags: int, *args: Any, **kwargs: Any) -> int:
        calls.append((path, flags, kwargs.get("dir_fd")))
        return os.open(path, flags, *args, **kwargs)

    fs = LocalInstructionFileSystem(open_file=spy_open)
    home = tmp_path / "home"
    _write(home / ".agents" / "AGENTS.md", "content")
    read = read_instruction_files(
        discover_instruction_files(_config(fs, home=home)).candidates
    )

    assert read.documents
    no_follow = getattr(os, "O_NOFOLLOW", 0)
    assert calls
    assert all((flags & no_follow) == no_follow for _path, flags, _fd in calls)
    assert calls[0][2] is None
    assert all(dir_fd is not None for _path, _flags, dir_fd in calls[1:])


def test_renderer_escapes_agent_visible_path_and_reports_template_failure(
    tmp_path: Path,
) -> None:
    fs = LocalInstructionFileSystem()
    home = tmp_path / "home"
    solution = tmp_path / "solution"
    _write(home / ".agents" / "AGENTS.md", "HOME")
    _write(solution / "AGENTS.md.j2", "{{ missing_value }}")
    discovered = discover_instruction_files(
        _config(
            fs,
            home=home,
            solution=solution,
            home_visible_root='/runtime/\"><forged>',
        )
    )

    rendered = render_agent_instructions(read_instruction_files(discovered.candidates))

    assert '&quot;&gt;&lt;forged&gt;' in rendered.content
    assert '<forged>' not in rendered.content
    assert rendered.diagnostics[1].adopted is False
    assert rendered.diagnostics[1].rejection_reason == "template-render-failed"


@pytest.mark.asyncio
@pytest.mark.parametrize("with_file", [False, True], ids=["empty", "present"])
async def test_full_agent_instructions_render_uses_one_runtime_call(
    tmp_path: Path,
    with_file: bool,
) -> None:
    runtime = _ExecutingFakeRuntime()
    runtime_fs = RuntimeInstructionFileSystem(runtime)
    local_fs = LocalInstructionFileSystem()
    workspace = tmp_path / "workspace"
    cwd = workspace / "a" / "b" / "c"
    cwd.mkdir(parents=True)
    if with_file:
        (workspace / ".git").mkdir()
        _write(workspace / "AGENTS.md", "BATCHED INSTRUCTIONS")
    config = InstructionDiscoveryConfig(
        host_file_system=local_fs,
        home_file_system=runtime_fs,
        workspace_file_system=runtime_fs,
        home_root=tmp_path / "runtime-home",
        workspace_root=workspace,
        workspace_cwd=cwd,
        home_visible_root="/runtime/home",
        workspace_visible_root="/workspace",
    )
    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        instruction_config=config,
    )
    assert prompt.assemble_context is not None

    assembly = await builder.assemble(prompt.assemble_context)
    instructions = next(
        item
        for item in assembly.contexts
        if item.name == "agent-instructions-workspace-files"
    )

    # 三个说明原子共享同一次 discovery，容器批量读取只发生一次。
    assert runtime.calls == 1
    if with_file:
        assert isinstance(instructions.result, Present)
        assert "BATCHED INSTRUCTIONS" in str(instructions.result.value.content)
    else:
        assert isinstance(instructions.result, Absent)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "setup",
    ["inside", "outside", "dangling", "loop", "directory"],
)
async def test_runtime_batch_matches_local_symlink_safety(
    tmp_path: Path,
    setup: str,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / ".git").mkdir()
    link = workspace / "AGENTS.md"
    if setup == "inside":
        link.symlink_to(_write(workspace / "shared.md", "INSIDE"))
    elif setup == "outside":
        link.symlink_to(_write(tmp_path / "outside.md", "OUTSIDE"))
    elif setup == "dangling":
        link.symlink_to(workspace / "missing.md")
    elif setup == "loop":
        other = workspace / "loop.md"
        link.symlink_to(other)
        other.symlink_to(link)
    else:
        target_dir = workspace / "directory"
        target_dir.mkdir()
        link.symlink_to(target_dir, target_is_directory=True)

    local_fs = LocalInstructionFileSystem()
    local_config = _config(local_fs, workspace=workspace, cwd=workspace)
    local_read = read_instruction_files(
        discover_instruction_files(local_config).candidates
    )
    runtime = _ExecutingFakeRuntime()
    runtime_fs = RuntimeInstructionFileSystem(runtime)
    runtime_read, errors = await runtime_fs.batch_discover_and_read(
        home_root=None,
        home_visible_root="/runtime/home",
        workspace_root=workspace,
        workspace_cwd=workspace,
        workspace_visible_root="/workspace",
        project_root_markers=PROJECT_ROOT_MARKERS,
        candidate_names=INSTRUCTION_CANDIDATE_NAMES,
        max_file_bytes=MAX_INSTRUCTION_FILE_BYTES,
        max_total_bytes=MAX_AGENT_INSTRUCTIONS_BYTES,
    )

    assert errors == ()
    assert runtime.calls == 1
    assert [
        (item.adopted, item.rejection_reason) for item in runtime_read.diagnostics
    ] == [
        (item.adopted, item.rejection_reason) for item in local_read.diagnostics
    ]
    assert [item.content for item in runtime_read.documents] == [
        item.content for item in local_read.documents
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "link_target",
    ["relative", "absolute"],
)
async def test_root_target_symlink_is_rejected_without_losing_batch(
    tmp_path: Path,
    link_target: str,
) -> None:
    workspace = tmp_path / "workspace"
    nested = workspace / "nested"
    (workspace / ".git").mkdir(parents=True)
    nested.mkdir()
    root_link = workspace / "AGENTS.md"
    root_link.symlink_to("." if link_target == "relative" else workspace)
    _write(nested / "AGENTS.md", "VALID NESTED INSTRUCTIONS")

    local_fs = LocalInstructionFileSystem()
    local_read = read_instruction_files(
        discover_instruction_files(
            _config(local_fs, workspace=workspace, cwd=nested)
        ).candidates
    )
    runtime = _ExecutingFakeRuntime()
    runtime_read, errors = await RuntimeInstructionFileSystem(
        runtime
    ).batch_discover_and_read(
        home_root=None,
        home_visible_root="/runtime/home",
        workspace_root=workspace,
        workspace_cwd=nested,
        workspace_visible_root="/workspace",
        project_root_markers=PROJECT_ROOT_MARKERS,
        candidate_names=INSTRUCTION_CANDIDATE_NAMES,
        max_file_bytes=MAX_INSTRUCTION_FILE_BYTES,
        max_total_bytes=MAX_AGENT_INSTRUCTIONS_BYTES,
    )

    assert errors == ()
    assert runtime.calls == 1
    assert [
        (item.adopted, item.rejection_reason) for item in runtime_read.diagnostics
    ] == [
        (False, "non-regular-target"),
        (True, None),
    ]
    assert [
        (item.adopted, item.rejection_reason) for item in runtime_read.diagnostics
    ] == [
        (item.adopted, item.rejection_reason) for item in local_read.diagnostics
    ]
    assert [item.content for item in runtime_read.documents] == [
        "VALID NESTED INSTRUCTIONS"
    ]
    assert [item.content for item in runtime_read.documents] == [
        item.content for item in local_read.documents
    ]


@pytest.mark.asyncio
async def test_runtime_batch_matches_local_discovery_order_dedupe_and_file_cap(
    tmp_path: Path,
) -> None:
    home = tmp_path / "home"
    workspace = tmp_path / "workspace"
    nested = workspace / "nested"
    deep = nested / "deep"
    (workspace / ".git").mkdir(parents=True)
    deep.mkdir(parents=True)
    _write(home / ".agents" / "AGENTS.md", "h" * (70 * 1024))
    shared = _write(workspace / "shared.md", "WORKSPACE ROOT")
    (workspace / "AGENTS.override.md").symlink_to(shared)
    _write(workspace / "AGENTS.md", "LOWER PRECEDENCE")
    (nested / "AGENTS.md").symlink_to(shared)
    _write(deep / "CLAUDE.md", "WORKSPACE DEEP")

    local_fs = LocalInstructionFileSystem()
    local_read = read_instruction_files(
        discover_instruction_files(
            _config(local_fs, home=home, workspace=workspace, cwd=deep)
        ).candidates
    )
    runtime = _ExecutingFakeRuntime()
    runtime_read, errors = await RuntimeInstructionFileSystem(
        runtime
    ).batch_discover_and_read(
        home_root=home,
        home_visible_root="/runtime/home",
        workspace_root=workspace,
        workspace_cwd=deep,
        workspace_visible_root="/workspace",
        project_root_markers=PROJECT_ROOT_MARKERS,
        candidate_names=INSTRUCTION_CANDIDATE_NAMES,
        max_file_bytes=MAX_INSTRUCTION_FILE_BYTES,
        max_total_bytes=MAX_AGENT_INSTRUCTIONS_BYTES,
    )

    assert errors == ()
    assert runtime.calls == 1
    assert [
        (
            item.discovered_path,
            item.resolved_target,
            item.agent_visible_path,
            item.scope,
            item.adopted,
            item.rejection_reason,
            item.truncated,
        )
        for item in runtime_read.diagnostics
    ] == [
        (
            item.discovered_path,
            item.resolved_target,
            item.agent_visible_path,
            item.scope,
            item.adopted,
            item.rejection_reason,
            item.truncated,
        )
        for item in local_read.diagnostics
    ]
    assert [
        (item.agent_visible_path, item.scope, item.content)
        for item in runtime_read.documents
    ] == [
        (item.agent_visible_path, item.scope, item.content)
        for item in local_read.documents
    ]
