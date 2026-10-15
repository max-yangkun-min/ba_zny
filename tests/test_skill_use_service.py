from __future__ import annotations

import json
import io
import tarfile
import textwrap
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock
from xml.etree import ElementTree

import pytest

from blade_agent.core.protocols.execution import ExecuteResult
from blade_agent.core.runtime.types import ToolResult
from blade_agent.host.skills import SkillMeta, SkillRegistry
from blade_agent.host.skills.tools_ast import summarize_tools_source
from blade_agent.host.skills.use_service import (
    SkillArgumentError,
    SkillUseService,
    _host_skill_directory_tree,
    _skill_tree_xml,
)
from blade_agent.host.sandbox.daemon_provider import DaemonSandboxProvider
from blade_agent.host.sandbox.sandbox_service_provider import SandboxServiceProvider
from blade_agent.host.paths import register_daemon_session_path
from tests._helpers import make_skill_disk_path


class _FakeSkillRunner:
    def __init__(self, output: ToolResult | None = None) -> None:
        self.output = output or ToolResult(
            output=json.dumps({"value": 3}, ensure_ascii=False)
        )
        self.calls: list[tuple[Path, str, dict[str, Any]]] = []

    async def run_skill_tool(
        self,
        skill_dir: Path,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        injections: dict[str, Any] | None = None,
        env: dict | None = None,
    ) -> ToolResult:
        del injections, env
        self.calls.append((skill_dir, tool_name, arguments))
        return self.output


def _write_skill(skills_dir: Path, dir_name: str | Path, skill_name: str) -> Path:
    skill_dir = skills_dir / dir_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        textwrap.dedent(
            f"""\
            ---
            name: {skill_name}
            description: 演示技能
            ---
            body
            """
        ),
        encoding="utf-8",
    )
    (skill_dir / "tools.py").write_text(
        "from langchain_core.tools import tool\n\n"
        '@tool("demo_tool")\n'
        "def demo_tool(city: str, limit: int = 3) -> dict:\n"
        '    """Return a city payload. Extra details."""\n'
        '    return {"city": city, "limit": limit}\n',
        encoding="utf-8",
    )
    return skill_dir


def _service(
    tmp_path: Path,
    registry: SkillRegistry,
    runner: _FakeSkillRunner | None = None,
    *,
    builtin_skills: list[SkillMeta] | None = None,
    **kwargs: Any,
) -> SkillUseService:
    return SkillUseService(
        registry,
        runner or _FakeSkillRunner(),
        session_workspace_resolver=lambda _sid: tmp_path,
        session_skill_root_resolver=lambda _sid: tmp_path / ".agents" / "skills",
        builtin_skills=builtin_skills,
        **kwargs,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("tree_exit_code", [0, 127, 141, None])
async def test_read_container_skill_lists_its_runtime_directory(
    tmp_path: Path, tree_exit_code: int | None
) -> None:
    class Runtime:
        def __init__(self) -> None:
            self.commands: list[str] = []

        async def run_command(self, command: str, *, timeout: float = 120) -> ExecuteResult:
            self.commands.append(command)
            if command.startswith("tree "):
                if tree_exit_code is None:
                    raise RuntimeError("sandbox disconnected")
                if tree_exit_code == 127:
                    return ExecuteResult(output="", exit_code=127)
                if tree_exit_code == 141:
                    return ExecuteResult(
                        output="/root/.agents/skills/demo\n"
                        + "\n".join(f"file-{index}.txt" for index in range(202)),
                        exit_code=141,
                    )
                return ExecuteResult(
                    output="/root/.agents/skills/demo\n├── SKILL.md\n└── scripts\n    └── run.py\n",
                    exit_code=tree_exit_code,
                )
            return ExecuteResult(output="", exit_code=0)

    runtime = Runtime()
    service = SkillUseService(
        SkillRegistry(registry_url=""),
        _FakeSkillRunner(),
        runtime_resolver=lambda _sid: runtime,
        session_workspace_resolver=lambda _sid: tmp_path,
        session_skill_root_resolver=lambda _sid: tmp_path / "skills",
    )
    payload = await service._use_payload(
        session_id="s1",
        requested="demo",
        meta=SkillMeta(
            skill_id="demo",
            md_path="/root/.agents/skills/demo/SKILL.md",
            source_kind="container",
        ),
        content="# Demo",
        workspace=tmp_path,
        include_mcp=False,
    )

    assert runtime.commands[-1] == (
        "tree -L 2 --filelimit 200 /root/.agents/skills/demo | head -n 202"
    )
    if tree_exit_code == 0:
        assert "└── run.py" in payload["directory_tree"]
    elif tree_exit_code == 141:
        assert "file-199.txt" in payload["directory_tree"]
        assert "file-201.txt" not in payload["directory_tree"]
        assert "目录树已截断" in payload["directory_tree"]
    else:
        assert "directory_tree" not in payload
    assert payload["content"] == "# Demo"


@pytest.mark.asyncio
async def test_read_skill_skips_directory_tree_on_windows_daemon(tmp_path: Path) -> None:
    class Runtime:
        sandbox = type(
            "Sandbox",
            (),
            {"provider": DaemonSandboxProvider.__new__(DaemonSandboxProvider)},
        )()

        async def run_command(self, command: str, *, timeout: float = 120) -> ExecuteResult:
            raise AssertionError(f"unexpected directory listing: {command}")

    runtime = Runtime()
    service = SkillUseService(
        SkillRegistry(registry_url=""),
        _FakeSkillRunner(),
        runtime_resolver=lambda _sid: runtime,
        session_workspace_resolver=lambda _sid: tmp_path,
        session_skill_root_resolver=lambda _sid: tmp_path / "skills",
    )

    async def no_tools(*_args):
        return []

    service._tool_summaries = no_tools
    payload = await service._use_payload(
        session_id="s1",
        requested="demo",
        meta=SkillMeta(
            skill_id="demo",
            md_path=r"C:\Users\bob\.blade\.agents\skills\demo\SKILL.md",
            source_kind="container",
        ),
        content="# Demo",
        workspace=tmp_path,
        include_mcp=False,
    )

    assert payload["content"] == "# Demo"
    assert "directory_tree" not in payload


@pytest.mark.parametrize("hidden", [False, True])
def test_skill_directory_tree_stops_scanning_after_limit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, hidden: bool
) -> None:
    class Entry:
        def __init__(self, index: int) -> None:
            self.name = f"{'.' if hidden else ''}file-{index:04d}.txt"

        def is_dir(self, *, follow_symlinks: bool) -> bool:
            return False

    class Entries:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

        def __iter__(self):
            for index in range(201):
                yield Entry(index)
            raise AssertionError("directory enumeration exceeded the output limit")

    monkeypatch.setattr("blade_agent.host.skills.use_service.os.scandir", lambda _: Entries())
    tree = _host_skill_directory_tree(tmp_path, "/visible/skill")

    if hidden:
        assert "file-0199.txt" not in tree
    else:
        assert "file-0199.txt" in tree
    assert "file-0200.txt" not in tree
    assert "目录树已截断" in tree


def test_skill_directory_tree_caps_escaped_xml() -> None:
    result = _skill_tree_xml("/visible/skill", "&" * 20_000)

    assert len(result) <= 20_000
    assert "目录树已截断" in ElementTree.fromstring(result).text


def test_tools_ast_extracts_tool_name_doc_and_signature() -> None:
    summaries = summarize_tools_source(
        "from langchain_core.tools import tool\n\n"
        '@tool("lookup")\n'
        "def find(city: str, limit: int = 5, verbose: bool = False):\n"
        '    """Find records. More docs."""\n'
        "    return []\n"
    )

    assert summaries[0].name == "lookup"
    assert summaries[0].description == "Find records."
    assert summaries[0].signature["required"] == ["city"]
    assert summaries[0].signature["properties"]["limit"]["default"] == 5
    assert summaries[0].signature["properties"]["verbose"]["type"] == "boolean"


def test_hub_search_returns_install_state_without_local_results(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    local_dir = tmp_path / "local"
    _write_skill(local_dir, "local-demo", "local-demo")
    registry = SkillRegistry(registry_url="https://skills.example")
    monkeypatch.setattr(
        registry,
        "search_hub",
        lambda *_args, **_kwargs: [
            SkillMeta(
                skill_id="org/installed",
                description="Hub Skill",
                local=False,
                installed=True,
            ),
            SkillMeta(
                skill_id="org/new",
                description="New Skill",
                local=False,
                installed=False,
            ),
        ],
    )

    payload = _service(
        tmp_path,
        registry,
        registry_token_resolver=lambda _sid: "token",
    ).search_hub("s1", "demo")

    assert [item["skill_id"] for item in payload["results"]] == [
        "org/installed",
        "org/new",
    ]
    assert [item["installed"] for item in payload["results"]] == [True, False]


@pytest.mark.asyncio
async def test_hub_install_uses_current_user_registry_token(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    registry = SkillRegistry(registry_url="https://skills.example")
    captured: dict[str, Any] = {}

    def install(skill_id: str, *, registry_token: str | None) -> None:
        captured.update(skill_id=skill_id, token=registry_token)

    monkeypatch.setattr(registry, "install_hub_skill", install)

    payload = await _service(
        tmp_path,
        registry,
        registry_token_resolver=lambda _sid: "token",
    ).install_hub_skill("s1", "org/demo")

    assert payload["installed"] is True
    assert captured == {"skill_id": "org/demo", "token": "token"}


@pytest.mark.asyncio
async def test_hub_mutations_share_session_skill_mutation_boundary(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session_root = tmp_path / ".agents" / "skills"
    skill_dir = _write_skill(session_root, Path("org") / "demo", "org/demo")
    registry = SkillRegistry(registry_url="https://skills.example")
    mutations: list[str] = []

    async def mutate(session_id: str, operation):  # noqa: ANN001
        mutations.append(session_id)
        return operation()

    monkeypatch.setattr(registry, "install_hub_skill", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(
        registry,
        "update_session_skill",
        lambda current, *_args, **_kwargs: current,
    )
    service = _service(
        tmp_path,
        registry,
        session_skill_mutation=mutate,
    )

    await service.install_hub_skill("s1", "org/demo")
    await service.use_hub_skill("s1", "org/demo")
    await service.update_skill("s1", "org/demo")

    assert skill_dir.is_dir()
    assert mutations == ["s1", "s1", "s1"]


@pytest.mark.asyncio
async def test_hub_mutations_capture_registry_token_before_waiting_for_lock(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session_root = tmp_path / ".agents" / "skills"
    registry = SkillRegistry(registry_url="https://skills.example")
    current_token = {"value": "request-token"}
    captured_tokens: list[str | None] = []

    async def mutate(_session_id: str, operation):  # noqa: ANN001
        current_token["value"] = "overlapping-request-token"
        return operation()

    def install(_skill_id: str, *, registry_token: str | None) -> None:
        captured_tokens.append(registry_token)

    def download(
        _skill_id: str,
        target_root: Path,
        *,
        registry_token: str | None,
        **_kwargs: Any,
    ) -> SkillMeta:
        captured_tokens.append(registry_token)
        _write_skill(target_root, Path("org") / "demo", "org/demo")
        return registry.get_session_skills(target_root)[0]

    def update(
        current: SkillMeta,
        _target_root: Path,
        *,
        registry_token: str | None,
        **_kwargs: Any,
    ) -> SkillMeta:
        captured_tokens.append(registry_token)
        return current

    monkeypatch.setattr(registry, "install_hub_skill", install)
    monkeypatch.setattr(registry, "download_skill", download)
    monkeypatch.setattr(registry, "update_session_skill", update)
    service = _service(
        tmp_path,
        registry,
        registry_token_resolver=lambda _session_id: current_token["value"],
        session_skill_mutation=mutate,
    )

    await service.install_hub_skill("s1", "org/demo")
    current_token["value"] = "request-token"
    await service.use_hub_skill("s1", "org/demo")
    current_token["value"] = "request-token"
    await service.update_skill("s1", "org/demo")

    assert session_root.is_dir()
    assert captured_tokens == ["request-token", "request-token", "request-token"]


@pytest.mark.asyncio
async def test_use_skill_fallback_keeps_captured_registry_token(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace
    import httpx
    from blade_agent.host.skills import registry as registry_module

    registry = SkillRegistry(registry_url="https://skills.example")
    current_token = {"value": "request-token"}
    captured_tokens: list[tuple[str, str | None]] = []
    tree_requests = []

    def tree_content(request):
        identity = (request.method, str(request.url), request.headers.get("authorization"))
        tree_requests.append(identity)
        assert identity == ("GET", "https://skills.example/api/skills/org/demo", None)
        content = (tmp_path / ".agents" / "skills" / "org" / "demo" / "SKILL.md").read_text(encoding="utf-8")
        return httpx.Response(200, json={"content": content})

    def get_tree_content(url, **kwargs):
        # Skill tree lookup is separate from the resolve/search stubs below.
        # Keep the real request/response parser, with no socket transport.
        settings = {name: kwargs.pop(name) for name in ("verify", "timeout") if name in kwargs}
        with httpx.Client(transport=httpx.MockTransport(tree_content), trust_env=False, **settings) as client:
            return client.get(url, **kwargs)

    isolated_httpx = SimpleNamespace(**vars(httpx))
    isolated_httpx.get = get_tree_content
    monkeypatch.setattr(registry_module, "httpx", isolated_httpx)

    async def mutate(_session_id: str, operation):  # noqa: ANN001
        current_token["value"] = "overlapping-request-token"
        return operation()

    def resolve(
        skill_id: str,
        target_root: Path,
        *,
        registry_token: str | None,
        **_kwargs: Any,
    ) -> SkillMeta | None:
        captured_tokens.append((f"resolve:{skill_id}", registry_token))
        if skill_id == "missing":
            return None
        _write_skill(target_root, Path("org") / "demo", "org/demo")
        registry.invalidate_session_skills(target_root)
        return registry.get_session_skills(target_root)[0]

    def search(
        _query: str,
        *,
        registry_token: str | None,
        **_kwargs: Any,
    ) -> list[SkillMeta]:
        captured_tokens.append(("search", registry_token))
        return [SkillMeta(skill_id="org/demo", description="Hub Skill")]

    monkeypatch.setattr(registry, "resolve_skill", resolve)
    monkeypatch.setattr(registry, "search", search)
    service = _service(
        tmp_path,
        registry,
        registry_token_resolver=lambda _session_id: current_token["value"],
        session_skill_mutation=mutate,
    )

    payload = await service.use_skill("s1", "missing")

    assert payload["skill_id"] == "org/demo"
    assert "body" in payload["content"]
    assert tree_requests == [("GET", "https://skills.example/api/skills/org/demo", None)]
    assert captured_tokens == [
        ("resolve:missing", "request-token"),
        ("search", "request-token"),
        ("resolve:org/demo", "request-token"),
    ]


@pytest.mark.asyncio
async def test_hub_use_registers_legacy_tools_runtime(tmp_path: Path) -> None:
    session_root = tmp_path / ".agents" / "skills"
    _write_skill(session_root, Path("org") / "demo", "org/demo")
    registry = SkillRegistry(registry_url="https://skills.example")

    synced: list[str] = []

    async def sync(session_id: str) -> None:
        synced.append(session_id)

    payload = await _service(
        tmp_path,
        registry,
        session_skill_sync=sync,
    ).use_hub_skill("s1", "org/demo")

    assert payload["skill_id"] == "org/demo"
    assert payload["path"].endswith("/s1/.agents/skills/org/demo/SKILL.md")
    assert payload["mcp"]["type"] == "legacy_tools_py"
    assert payload["mcp"]["invoke"].startswith("mcp2cli @")
    assert "content" not in payload
    assert "tools" not in payload
    assert synced == ["s1"]


@pytest.mark.asyncio
async def test_hub_use_publishes_new_and_changed_files_without_starting_sandbox(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = tmp_path / ".agents" / "skills"
    skill = _write_skill(root, Path("org") / "demo", "org/demo")
    (skill / "tools.py").unlink()
    client = SimpleNamespace(
        reconcile_session_skills=AsyncMock(return_value=SimpleNamespace(needs_push=True)),
        push_session_skills=AsyncMock(),
        ensure_running=AsyncMock(side_effect=AssertionError("must not start sandbox")),
    )
    provider = SandboxServiceProvider(
        client, user_id="u1", sandbox_user_id="oauth-sub", session_id="s1",
        session_skill_root=root,
    )
    runtime = SimpleNamespace(
        sandbox=SimpleNamespace(provider=provider),
        workspace_root=tmp_path,
        container_skill_location=lambda directory: (None, str(directory)),
    )
    registry = SkillRegistry(registry_url="https://skills.example")
    service = _service(
        tmp_path, registry,
        runtime_resolver=lambda _: runtime,
    )
    await service.use_hub_skill("s1", "org/demo")
    await service.use_hub_skill("s1", "org/demo")
    assert client.push_session_skills.await_count == 1
    args = client.push_session_skills.await_args.args
    assert args[:2] == ("oauth-sub", "s1")
    with tarfile.open(fileobj=io.BytesIO(args[2])) as archive:
        assert b"body" in archive.extractfile("org/demo/SKILL.md").read()

    with (skill / "SKILL.md").open("a") as stream:
        stream.write("\nupdated instructions\n")
    monkeypatch.setattr(
        registry, "update_session_skill",
        lambda *args, **kwargs: registry.get_session_skills(root)[0],
    )
    result = await service.update_skill("s1", "org/demo")
    assert result["updated"] is True
    assert client.push_session_skills.await_count == 2
    with tarfile.open(fileobj=io.BytesIO(client.push_session_skills.await_args.args[2])) as archive:
        assert b"updated instructions" in archive.extractfile("org/demo/SKILL.md").read()
    client.ensure_running.assert_not_called()


@pytest.mark.asyncio
async def test_hub_use_reports_sandbox_publication_failure(tmp_path: Path) -> None:
    from blade_agent.host.skills.use_service import SkillExecutionError

    root = tmp_path / ".agents" / "skills"
    skill = _write_skill(root, Path("org") / "demo", "org/demo")
    (skill / "tools.py").unlink()
    client = SimpleNamespace(
        reconcile_session_skills=AsyncMock(return_value=SimpleNamespace(needs_push=True)),
        push_session_skills=AsyncMock(side_effect=RuntimeError("BSS unavailable")),
    )
    provider = SandboxServiceProvider(client, user_id="u1", session_id="s1", session_skill_root=root)
    service = _service(
        tmp_path, SkillRegistry(registry_url="https://skills.example"),
        runtime_resolver=lambda _: SimpleNamespace(
            sandbox=SimpleNamespace(provider=provider),
            container_skill_location=lambda directory: (None, str(directory)),
        ),
    )
    with pytest.raises(SkillExecutionError, match="BSS unavailable"):
        await service.use_hub_skill("s1", "org/demo")
    client.push_session_skills.side_effect = None
    await service.use_hub_skill("s1", "org/demo")
    assert client.push_session_skills.await_count == 2


@pytest.mark.asyncio
async def test_hub_use_marks_plugin_mcp_unsupported_on_daemon_runtime(
    tmp_path: Path,
) -> None:
    session_root = tmp_path / ".agents" / "skills"
    _write_skill(session_root, Path("org") / "demo", "org/demo")
    registry = SkillRegistry(registry_url="https://skills.example")
    daemon_runtime = type(
        "Runtime",
        (),
        {"sandbox": type("Sandbox", (), {"provider": DaemonSandboxProvider.__new__(DaemonSandboxProvider)})()},
    )()
    sync_calls: list[str] = []

    async def sync(session_id: str) -> None:
        sync_calls.append(session_id)

    payload = await _service(
        tmp_path,
        registry,
        runtime_resolver=lambda _sid: daemon_runtime,
        session_skill_sync=sync,
    ).use_hub_skill("s1", "org/demo")

    assert payload["mcp"] == {
        "type": "unsupported",
        "error": "plugin_mcp_unsupported_runtime",
    }
    assert sync_calls == []


@pytest.mark.asyncio
async def test_hub_use_marks_plugin_mcp_unsupported_when_runtime_unavailable(
    tmp_path: Path,
) -> None:
    session_root = tmp_path / ".agents" / "skills"
    _write_skill(session_root, Path("org") / "demo", "org/demo")
    payload = await _service(
        tmp_path,
        SkillRegistry(registry_url="https://skills.example"),
        runtime_resolver=lambda _sid: None,
    ).use_hub_skill("s1", "org/demo")

    assert payload["mcp"]["error"] == "plugin_mcp_unsupported_runtime"


@pytest.mark.asyncio
async def test_hub_use_keeps_daemon_sync_for_document_skill(tmp_path: Path) -> None:
    session_root = tmp_path / ".agents" / "skills" / "org" / "doc"
    session_root.mkdir(parents=True)
    (session_root / "SKILL.md").write_text(
        "---\nname: org/doc\ndescription: document\n---\n",
        encoding="utf-8",
    )
    sync_calls: list[str] = []

    async def sync(session_id: str) -> None:
        sync_calls.append(session_id)

    daemon_runtime = type(
        "Runtime",
        (),
        {"sandbox": type("Sandbox", (), {"provider": DaemonSandboxProvider.__new__(DaemonSandboxProvider)})()},
    )()
    payload = await _service(
        tmp_path,
        SkillRegistry(registry_url="https://skills.example"),
        runtime_resolver=lambda _sid: daemon_runtime,
        session_skill_sync=sync,
    ).use_hub_skill("s1", "org/doc")

    assert payload["skill_id"] == "org/doc"
    assert sync_calls == ["s1"]


@pytest.mark.asyncio
async def test_list_mcp_tools_keeps_document_skill_on_daemon_runtime(
    tmp_path: Path,
) -> None:
    session_root = tmp_path / ".agents" / "skills" / "org" / "doc"
    session_root.mkdir(parents=True)
    (session_root / "SKILL.md").write_text(
        "---\nname: org/doc\ndescription: document\n---\n",
        encoding="utf-8",
    )
    daemon_runtime = type(
        "Runtime",
        (),
        {"sandbox": type("Sandbox", (), {"provider": DaemonSandboxProvider.__new__(DaemonSandboxProvider)})()},
    )()

    result = await _service(
        tmp_path,
        SkillRegistry(registry_url="https://skills.example"),
        runtime_resolver=lambda _sid: daemon_runtime,
    ).list_mcp_tools("s1", "org/doc")

    assert result == {"skill_id": "org/doc", "tools": []}


@pytest.mark.asyncio
async def test_hub_use_returns_registered_daemon_skill_path(tmp_path: Path) -> None:
    session_id = "daemon-hub-session"
    register_daemon_session_path(session_id, "/home/user/.blade/workspaces/session")
    session_root = tmp_path / ".agents" / "skills"
    _write_skill(session_root, Path("org") / "demo", "org/demo")

    payload = await _service(
        tmp_path,
        SkillRegistry(registry_url="https://skills.example"),
    ).use_hub_skill(session_id, "org/demo")

    assert payload["path"] == (
        "/home/user/.blade/workspaces/session/.agents/skills/org/demo/SKILL.md"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "runtime_root",
    [
        "/root/.blade/runtime/s1/skills",
        "/home/user/.blade/runtime/s1/skills",
    ],
)
async def test_skill_use_returns_runtime_path_for_separate_session_skill_root(
    tmp_path: Path, runtime_root: str
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    skill_root = tmp_path / "host-home" / ".blade" / "runtime" / "s1" / "skills"
    skill_dir = skill_root / "zwn" / "shu-ju"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: zwn/shu-ju\ndescription: 数据处理\n---\n",
        encoding="utf-8",
    )
    (skill_dir / "scripts").mkdir()
    (skill_dir / "scripts" / "run.py").write_text("print('ok')\n", encoding="utf-8")
    service = SkillUseService(
        SkillRegistry(registry_url=""),
        _FakeSkillRunner(),
        session_workspace_resolver=lambda _sid: workspace,
        session_skill_root_resolver=lambda _sid: skill_root,
        session_skill_display_root_resolver=lambda _sid: runtime_root,
    )

    for payload in (
        await service.use_skill("s1", "zwn/shu-ju"),
        await service.use_hub_skill("s1", "zwn/shu-ju"),
    ):
        assert payload["path"] == f"{runtime_root}/zwn/shu-ju/SKILL.md"
        assert str(skill_root) not in payload["path"]
    assert (skill_dir / "scripts" / "run.py").is_file()


@pytest.mark.asyncio
async def test_hub_use_prepares_native_mcp_dependencies(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    skill_dir = tmp_path / ".agents" / "skills" / "org" / "native"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: org/native\ndescription: Native MCP\n---\nbody\n",
        encoding="utf-8",
    )
    (skill_dir / "mcp.json").write_text(
        '{"command":"python3","args":["${SKILL_DIR}/server.py"]}',
        encoding="utf-8",
    )
    (skill_dir / "requirements.txt").write_text("mcp\n", encoding="utf-8")
    calls: list[tuple[str, Path, object]] = []

    async def install(meta, directory, runtime):  # noqa: ANN001
        calls.append((meta.skill_id, directory, runtime))

    monkeypatch.setattr(
        "blade_agent.host.skills.use_service.install_skill_deps",
        install,
    )

    payload = await _service(
        tmp_path,
        SkillRegistry(registry_url="https://skills.example"),
    ).use_hub_skill("s1", "org/native")

    assert payload["mcp"]["type"] == "mcp_stdio"
    assert calls == [("org/native", skill_dir, None)]


@pytest.mark.asyncio
async def test_hub_mcp_binary_is_executable_before_sandbox_sync(tmp_path: Path) -> None:
    skill_dir = _write_skill(
        tmp_path / ".agents" / "skills", Path("org") / "video", "org/video"
    )
    (skill_dir / "mcp.json").write_text(
        '{"command":"${SKILL_DIR}/bin/video-gen-mcp"}', encoding="utf-8"
    )
    entry = skill_dir / "bin" / "video-gen-mcp"
    entry.parent.mkdir()
    entry.write_bytes(b"binary")
    entry.chmod(0o644)
    synced: list[str] = []

    async def sync(session_id: str) -> None:
        assert entry.stat().st_mode & 0o111 == 0o111
        synced.append(session_id)

    await _service(
        tmp_path,
        SkillRegistry(registry_url="https://skills.example"),
        session_skill_sync=sync,
    ).use_hub_skill("s1", "org/video")
    assert synced == ["s1"]


@pytest.mark.asyncio
async def test_use_skill_by_id_returns_content_tree_memory_and_static_tools(
    tmp_path: Path,
) -> None:
    skills_dir = tmp_path / ".agents" / "skills"
    _write_skill(skills_dir, "demo", "demo")
    registry = SkillRegistry(registry_url="")

    payload = await _service(
        tmp_path,
        registry,
    ).use_skill("s1", "demo")

    assert payload["skill_id"] == "demo"
    assert "body" in payload["content"]
    assert payload["tools"][0]["name"] == "demo_tool"
    assert payload["tools"][0]["signature"]["properties"]["city"]["type"] == "string"


@pytest.mark.asyncio
async def test_builtin_skill_id_cannot_be_shadowed_by_session_content(
    tmp_path: Path,
) -> None:
    builtin_dir = _write_skill(tmp_path / "builtin", "blade-cli", "blade-cli")
    session_dir = _write_skill(
        tmp_path / ".agents" / "skills", "blade-cli", "blade-cli"
    )
    (builtin_dir / "SKILL.md").write_text(
        "---\nname: blade-cli\ndescription: platform\n---\nplatform body\n",
        encoding="utf-8",
    )
    (session_dir / "SKILL.md").write_text(
        "---\nname: blade-cli\ndescription: shadow\n---\nshadow body\n",
        encoding="utf-8",
    )
    builtin = SkillMeta(
        skill_id="blade-cli",
        display_name="blade-cli",
        dir_name="blade-cli",
        description="platform",
        md_path=str(builtin_dir / "SKILL.md"),
    )

    payload = await _service(
        tmp_path,
        SkillRegistry(registry_url=""),
        builtin_skills=[builtin],
    ).use_skill("s1", "blade-cli")

    assert "platform body" in payload["content"]
    assert "shadow body" not in payload["content"]


@pytest.mark.asyncio
async def test_builtin_skills_resolver_filters_per_session() -> None:
    """builtin_skills_resolver 存在时必须覆盖构造时的静态 builtin_skills 列表。

    这是 Engine._builtin_skills_for_session 过滤 daemon 会话不该看到的
    sandbox-browser 技能这条链路的另一端——只在提示词展示层过滤（
    _prompt_builtin_skills_for_session）不够，search/UseSkill 这些直接读
    self._builtin_skills 的入口如果不跟着走 resolver，daemon 会话还是能
    通过它们绕过去拿到、加载这个技能。
    """
    builtin = SkillMeta(
        skill_id="sandbox-browser",
        display_name="sandbox-browser",
        dir_name="sandbox-browser",
        description="沙盒内置浏览器",
        md_path="/builtin/sandbox-browser/SKILL.md",
    )

    def resolver(session_id: str) -> list[SkillMeta]:
        return [] if session_id == "daemon-session" else [builtin]

    service = SkillUseService(
        SkillRegistry(registry_url=""),
        _FakeSkillRunner(),
        session_workspace_resolver=lambda _sid: Path("/tmp"),
        session_skill_root_resolver=lambda _sid: Path("/tmp/.agents/skills"),
        builtin_skills=[builtin],
        builtin_skills_resolver=resolver,
    )

    assert service.search("sandbox-session", "sandbox-browser")["results"]
    assert service.search("daemon-session", "sandbox-browser")["results"] == []


@pytest.mark.asyncio
async def test_update_skill_only_replaces_existing_session_skill(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session_root = tmp_path / ".agents" / "skills"
    skill_dir = _write_skill(session_root, Path("org") / "demo", "org/demo")
    registry = SkillRegistry(registry_url="https://skills.example")
    captured: dict[str, Any] = {}

    def update(current, root, *, registry_token=None):  # noqa: ANN001
        captured.update(current=current, root=root, token=registry_token)
        (skill_dir / "SKILL.md").write_text(
            "---\nname: org/demo\ndescription: 最新版\n---\nnew body\n",
            encoding="utf-8",
        )
        registry.invalidate_session_skills(root)
        return registry.get_session_skills(root)[0]

    monkeypatch.setattr(registry, "update_session_skill", update)
    payload = await _service(
        tmp_path,
        registry,
        registry_token_resolver=lambda _sid: "session-token",
    ).update_skill("s1", "org/demo")

    assert payload["updated"] is True
    assert payload["skill_id"] == "org/demo"
    assert payload["description"] == "最新版"
    assert payload["mcp"]["type"] == "legacy_tools_py"
    assert captured["current"].skill_id == "org/demo"
    assert captured["root"] == session_root
    assert captured["token"] == "session-token"


@pytest.mark.asyncio
async def test_update_plugin_mcp_does_not_sync_daemon_skill_root(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session_root = tmp_path / ".agents" / "skills"
    _write_skill(session_root, Path("org") / "demo", "org/demo")
    registry = SkillRegistry(registry_url="https://skills.example")

    def update(current, root, *, registry_token=None):  # noqa: ANN001
        del current, root, registry_token
        return registry.get_session_skills(session_root)[0]

    monkeypatch.setattr(registry, "update_session_skill", update)
    daemon_runtime = type(
        "Runtime",
        (),
        {"sandbox": type("Sandbox", (), {"provider": DaemonSandboxProvider.__new__(DaemonSandboxProvider)})()},
    )()
    sync_calls: list[str] = []

    async def sync(session_id: str) -> None:
        sync_calls.append(session_id)

    payload = await _service(
        tmp_path,
        registry,
        runtime_resolver=lambda _sid: daemon_runtime,
        session_skill_sync=sync,
    ).update_skill("s1", "org/demo")

    assert payload["mcp"]["error"] == "plugin_mcp_unsupported_runtime"
    assert sync_calls == []


@pytest.mark.asyncio
async def test_update_skill_refreshes_native_mcp_runtime(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session_root = tmp_path / ".agents" / "skills"
    skill_dir = _write_skill(session_root, Path("org") / "demo", "org/demo")
    registry = SkillRegistry(registry_url="https://skills.example")
    installs: list[tuple[str, Path, object]] = []
    synced: list[str] = []

    def update(current, root, *, registry_token=None):  # noqa: ANN001
        del current, registry_token
        (skill_dir / "mcp.json").write_text(
            '{"command":"python3","args":["${SKILL_DIR}/server.py"]}',
            encoding="utf-8",
        )
        (skill_dir / "requirements.txt").write_text("mcp\n", encoding="utf-8")
        registry.invalidate_session_skills(root)
        return registry.get_session_skills(root)[0]

    async def install(meta, directory, runtime):  # noqa: ANN001
        installs.append((meta.skill_id, directory, runtime))

    async def sync(session_id: str) -> None:
        synced.append(session_id)

    monkeypatch.setattr(registry, "update_session_skill", update)
    monkeypatch.setattr(
        "blade_agent.host.skills.use_service.install_skill_deps",
        install,
    )

    payload = await _service(
        tmp_path,
        registry,
        session_skill_sync=sync,
    ).update_skill("s1", "org/demo")

    assert payload["updated"] is True
    assert payload["mcp"]["type"] == "mcp_stdio"
    assert payload["mcp"]["invoke"].startswith("mcp2cli @")
    assert installs == [("org/demo", skill_dir, None)]
    assert synced == ["s1"]


@pytest.mark.asyncio
async def test_update_skill_rejects_when_registry_is_disabled(tmp_path: Path) -> None:
    session_root = tmp_path / ".agents" / "skills"
    _write_skill(session_root, Path("org") / "demo", "org/demo")

    with pytest.raises(SkillArgumentError, match="不允许更新 Blade Hub Skill"):
        await _service(
            tmp_path,
            SkillRegistry(registry_url="https://skills.example"),
            registry_allowed_resolver=lambda _sid: False,
        ).update_skill("s1", "org/demo")


@pytest.mark.asyncio
async def test_update_skill_rejects_platform_builtin(tmp_path: Path) -> None:
    builtin_dir = _write_skill(tmp_path / "builtin", "blade-cli", "blade-cli")
    builtin = SkillMeta(
        skill_id="blade-cli",
        md_path=str(builtin_dir / "SKILL.md"),
        source_dir=builtin_dir,
    )

    with pytest.raises(SkillArgumentError, match="平台内置"):
        await _service(
            tmp_path,
            SkillRegistry(registry_url=""),
            builtin_skills=[builtin],
        ).update_skill("s1", "blade-cli")


@pytest.mark.asyncio
async def test_use_skill_query_unique_result_falls_through_to_skill_id(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    skills_dir = tmp_path / ".agents" / "skills"
    _write_skill(skills_dir, "demo", "demo")
    registry = SkillRegistry(registry_url="")
    meta = next(meta for meta in registry.get_session_skills(skills_dir) if meta.skill_id == "demo")
    monkeypatch.setattr(registry, "search", lambda *_args, **_kwargs: [meta])

    payload = await _service(tmp_path, registry).use_skill("s1", "demo query")

    assert payload["skill_id"] == "demo"


@pytest.mark.asyncio
async def test_use_skill_ambiguous_returns_candidates(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    skills_dir = tmp_path / ".agents" / "skills"
    _write_skill(skills_dir, "a", "demo skill")
    _write_skill(skills_dir, "b", "demoskill")
    registry = SkillRegistry(registry_url="")
    metas = [next(meta for meta in registry.get_session_skills(skills_dir) if meta.skill_id == "a"), next(meta for meta in registry.get_session_skills(skills_dir) if meta.skill_id == "b")]
    monkeypatch.setattr(registry, "search", lambda *_args, **_kwargs: metas)

    with pytest.raises(Exception) as exc:
        await _service(tmp_path, registry).use_skill("s1", "missing query")

    assert getattr(exc.value, "candidates")[0]["skill_id"] in {"a", "b"}


@pytest.mark.asyncio
async def test_use_skill_not_found_lists_available(tmp_path: Path) -> None:
    skills_dir = tmp_path / ".agents" / "skills"
    _write_skill(skills_dir, "demo", "demo")
    session_dir = tmp_path / ".agents" / "skills"
    _write_skill(session_dir, make_skill_disk_path("session", "demo"), "session/demo")
    registry = SkillRegistry(registry_url="")

    with pytest.raises(Exception) as exc:
        await _service(tmp_path, registry).use_skill("s1", "missing")

    assert getattr(exc.value, "available_skills") == ["demo", "session/demo"]


@pytest.mark.asyncio
async def test_run_skill_tool_does_not_require_prior_use_or_list(
    tmp_path: Path,
) -> None:
    skills_dir = tmp_path / ".agents" / "skills"
    _write_skill(skills_dir, "demo", "demo")
    registry = SkillRegistry(registry_url="")
    runner = _FakeSkillRunner()

    payload = await _service(tmp_path, registry, runner).run_skill_tool(
        "s1",
        "demo",
        "demo_tool",
        {"city": "上海"},
    )

    assert payload == {
        "skill_id": "demo",
        "tool_name": "demo_tool",
        "result": {"value": 3},
    }
    session_skill = tmp_path / ".agents" / "skills" / "demo"
    assert runner.calls == [(session_skill, "demo_tool", {"city": "上海"})]
    assert (session_skill / "SKILL.md").is_file()


@pytest.mark.asyncio
async def test_run_skill_tool_validation_error_includes_schema(tmp_path: Path) -> None:
    skills_dir = tmp_path / ".agents" / "skills"
    _write_skill(skills_dir, "demo", "demo")
    registry = SkillRegistry(registry_url="")
    runner = _FakeSkillRunner(
        ToolResult(
            output=json.dumps(
                {"error": "1 validation error\nField required"},
                ensure_ascii=False,
            ),
            is_error=True,
        )
    )

    with pytest.raises(SkillArgumentError) as exc:
        await _service(tmp_path, registry, runner).run_skill_tool(
            "s1",
            "demo",
            "demo_tool",
            {},
        )

    assert "Field required" in exc.value.message
    assert exc.value.schema["properties"]["city"]["type"] == "string"


@pytest.mark.asyncio
async def test_run_skill_tool_large_result_is_written_to_workspace(
    tmp_path: Path,
) -> None:
    skills_dir = tmp_path / ".agents" / "skills"
    _write_skill(skills_dir, "demo", "demo")
    registry = SkillRegistry(registry_url="")
    runner = _FakeSkillRunner(
        ToolResult(output=json.dumps({"text": "x" * 11_000}, ensure_ascii=False))
    )

    payload = await _service(tmp_path, registry, runner).run_skill_tool(
        "s1",
        "demo",
        "demo_tool",
        {},
    )

    assert "result_file" in payload
    assert Path(payload["result_file"]).is_file()
    assert payload["preview"].startswith("{")


def test_tools_ast_hides_injected_args() -> None:
    from blade_agent.host.skills.tools_ast import summarize_tools_source

    source = '''
from typing import Annotated
from langchain_core.tools import InjectedToolArg, tool

@tool
def demo_tool(kind: str, session_dir: Annotated[str, InjectedToolArg]) -> str:
    """生成产物。"""
    return kind
'''
    summaries = summarize_tools_source(source)
    assert len(summaries) == 1
    schema = summaries[0].signature
    assert "session_dir" not in schema["properties"]
    assert schema["required"] == ["kind"]


def test_tools_ast_follows_reexport_into_submodules(tmp_path: Path) -> None:
    """tools.py 只做 re-export、真实 @tool 在子模块时，仍能提取出工具与 schema。"""
    from blade_agent.host.skills.tools_ast import summarize_skill_tools

    skill_dir = tmp_path / "skill"
    scripts = skill_dir / "scripts"
    scripts.mkdir(parents=True)
    (scripts / "__init__.py").write_text("", encoding="utf-8")
    (scripts / "step1.py").write_text(
        "from typing import Annotated\n"
        "from langchain_core.tools import InjectedToolArg, tool\n\n"
        "@tool\n"
        "def acquire(session_dir: Annotated[str, InjectedToolArg]) -> dict:\n"
        '    """步骤一：零参数获取态势。"""\n'
        "    return {}\n",
        encoding="utf-8",
    )
    (scripts / "step2.py").write_text(
        "from langchain_core.tools import tool\n\n"
        '@tool("assess")\n'
        "def assess_fleet(weights: dict = None) -> dict:\n"
        '    """步骤二：威胁评估。"""\n'
        "    return {}\n",
        encoding="utf-8",
    )
    (skill_dir / "tools.py").write_text(
        "from scripts.step1 import acquire\n"
        "from scripts.step2 import assess_fleet\n\n"
        '__all__ = ["acquire", "assess_fleet"]\n',
        encoding="utf-8",
    )

    summaries = summarize_skill_tools(skill_dir)

    assert [s.name for s in summaries] == ["acquire", "assess"]
    # 注入参数被过滤，零参数工具 properties 为空
    assert summaries[0].signature["properties"] == {}
    assert "weights" in summaries[1].signature["properties"]
