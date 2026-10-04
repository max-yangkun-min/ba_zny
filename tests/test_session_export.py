"""会话导出：验证流式打包——边打包边产出、内存恒定、媒体文件不重复压缩。"""

from __future__ import annotations

import io
import json
import os
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from blade_agent.host.solutions import BuiltinSolutionRef, CreateFromSessionSnapshot
from blade_agent.host.solutions.manifest import SolutionLoadError
from blade_agent.server.routes import _session_import_export
from blade_agent.server.routes._session_import_export import (
    _iter_session_export_zip,
    _prepare_session_export,
    build_session_export_response,
    import_session_zip,
)


def _export_zip_bytes(
    session_root: Path, root_name: str, metadata: dict, **kwargs
) -> bytes:
    """测试专用：把 _prepare_session_export（前置校验）+ _iter_session_export_zip
    （纯流式打包）串起来，模拟 build_session_export_response 实际的调用顺序。
    校验失败时 _prepare_session_export 直接抛 HTTPException（不用等到消费流）。
    """
    files_by_root, explicit_sources = _prepare_session_export(
        session_root, root_name, **kwargs
    )
    return b"".join(
        _iter_session_export_zip(root_name, metadata, files_by_root, explicit_sources)
    )


class _FakeEngine:
    """最小 engine 替身，只提供 build_session_export_response 用到的两个方法。"""

    def __init__(self, sandbox: Path) -> None:
        self._sandbox = sandbox
        runtime_root = sandbox.parent / "runtime" / sandbox.name
        skill_root = runtime_root / "session-skills"
        skill_root.mkdir(parents=True, exist_ok=True)
        skill_root.joinpath(".sources.json").write_text("[]", encoding="utf-8")
        metadata_root = runtime_root / ".blade"
        metadata_root.mkdir(parents=True, exist_ok=True)
        self.session_manager = _FakeSessionManager(skill_root, metadata_root)

    def get_session_sandbox(self, _session_id: str) -> Path:
        # 真实的 sandbox_workspace_for_session 直接返回该会话/项目自己的沙盒目录，
        # 不再嵌套在额外的 workspace/ 子目录下。
        return self._sandbox

    def get_session(self, _session_id: str):
        return None


class _FakeSessionManager:
    def __init__(self, skill_root: Path, metadata_root: Path) -> None:
        self._skill_root = skill_root
        self._metadata_root = metadata_root

    def blade_meta_dir(self, _session_id: str) -> Path:
        return self._metadata_root

    def sandbox_skill_root(self, _session_id: str) -> Path:
        return self._skill_root


class _SolutionSessionEngine:
    """模拟挂了内置 Solution 的会话（草稿、普通对话、项目会话现在都满足这一点），
    但技能快照缺失——用来验证 is_project_session 是否正确决定要不要强制要求
    完整快照（草稿/普通对话应当降级跳过，项目会话应当报错）。
    """

    def __init__(self, sandbox: Path) -> None:
        self._sandbox = sandbox
        metadata_root = sandbox.parent / ".blade"
        metadata_root.mkdir(parents=True, exist_ok=True)
        self.session_manager = _FakeSessionManager(
            sandbox.parent / "missing-skills", metadata_root
        )

    def get_session_sandbox(self, _session_id: str) -> Path:
        return self._sandbox

    def get_session(self, _session_id: str):
        return SimpleNamespace(
            solution_identity=object(),
            intent="demo",
            template_id=None,
            solution_id="app-dev",
            biz_role_id=None,
        )

    def get_session_solution_snapshot(self, session_id: str):
        return SimpleNamespace(
            skill_snapshot_root=self.session_manager.sandbox_skill_root(session_id)
        )


class _RaisingSolutionSessionEngine(_SolutionSessionEngine):
    """真实引擎的 get_session_solution_snapshot() 在快照缺失/损坏时会直接抛
    CorruptedSessionError，而不是返回 None。用这个替身模拟同样的"调用即报错"
    行为，验证非项目会话导出根本不会调用它。
    """

    def get_session_solution_snapshot(self, session_id: str):
        raise RuntimeError(
            "get_session_solution_snapshot should not be called for non-project sessions"
        )


def test_export_streams_zip_in_chunks_with_media_uncompressed(tmp_path: Path) -> None:
    session_root = tmp_path / "0521-test"
    workspace = session_root / "workspace"
    workspace.mkdir(parents=True)
    workspace.joinpath("notes.md").write_text("hello world", encoding="utf-8")
    # 不可压缩内容，模拟视频文件；够大以产出多个分片
    workspace.joinpath("clip.mp4").write_bytes(os.urandom(2_000_000))

    files_by_root, explicit_sources = _prepare_session_export(session_root, "0521-test")
    chunks = list(
        _iter_session_export_zip(
            "0521-test", {"intent": "demo"}, files_by_root, explicit_sources
        )
    )

    # 流式：分多次产出，而不是一坨憋到最后
    assert len(chunks) > 1, "导出应边打包边分片产出"

    data = b"".join(chunks)
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        assert zf.testzip() is None, "产出的 zip 应完整可解"
        infos = {info.filename: info for info in zf.infolist()}
        assert "0521-test/workspace/notes.md" in infos
        assert "0521-test/workspace/clip.mp4" in infos
        assert "0521-test/session_metadata.json" in infos
        # 媒体文件用 STORED，不浪费 CPU 做无效压缩
        assert infos["0521-test/workspace/clip.mp4"].compress_type == zipfile.ZIP_STORED
        # 文本文件仍走 DEFLATED
        assert (
            infos["0521-test/workspace/notes.md"].compress_type == zipfile.ZIP_DEFLATED
        )
        assert zf.read("0521-test/workspace/notes.md") == b"hello world"


def test_export_skips_ignored_dirs(tmp_path: Path) -> None:
    session_root = tmp_path / "0521-ignore"
    workspace = session_root / "workspace"
    workspace.mkdir(parents=True)
    workspace.joinpath("keep.txt").write_text("keep", encoding="utf-8")
    node_modules = workspace / "node_modules"
    node_modules.mkdir()
    node_modules.joinpath("junk.js").write_text("junk", encoding="utf-8")

    data = _export_zip_bytes(session_root, "0521-ignore", {})
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        names = zf.namelist()
    assert any(n.endswith("workspace/keep.txt") for n in names)
    assert not any("node_modules" in n for n in names), "node_modules 应被排除"


def test_export_rejects_sandbox_top_level_blade_collision(tmp_path: Path) -> None:
    """会话工作区顶层如果自己有一个叫 .blade 的文件/目录，会跟平台运行元数据
    共用同一个归档前缀 <root>/.blade/，导入时没法区分哪些字节是用户文件、
    哪些是平台元数据。宁可导出直接报错，也不能静默把用户文件当元数据处理，
    导致它从工作区里消失。
    """
    session_root = tmp_path / "session"
    session_root.mkdir()
    (session_root / ".blade").mkdir()
    (session_root / ".blade" / "user.txt").write_text(
        "real user file", encoding="utf-8"
    )

    with pytest.raises(HTTPException, match=r"\.blade") as exc_info:
        _export_zip_bytes(session_root, "session", {})
    assert exc_info.value.status_code == 400


def test_export_excludes_office_preview_cache_instead_of_rejecting(
    tmp_path: Path,
) -> None:
    """Office 文件转 PDF 预览的产物缓存在 .blade/preview-cache/ 下——这是平台
    自己写的、可重新生成的缓存，不是用户数据，物理上却落在沙盒顶层。预览过
    Office 文件的会话不能因为这个缓存目录被 .blade 保留名检测误伤、整个导出
    失败；缓存本身也不用打进导出包，直接排除。
    """
    session_root = tmp_path / "session"
    session_root.mkdir()
    session_root.joinpath("notes.md").write_text("real content", encoding="utf-8")
    cache_dir = session_root / ".blade" / "preview-cache"
    cache_dir.mkdir(parents=True)
    cache_dir.joinpath("deadbeef.pdf").write_bytes(b"%PDF-1.4 fake cached pdf")

    data = _export_zip_bytes(session_root, "session", {})

    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        names = zf.namelist()
    assert any(n.endswith("notes.md") for n in names)
    assert not any("preview-cache" in n for n in names), "预览缓存不应打进导出包"


def test_export_excludes_skill_results_cache_instead_of_rejecting(
    tmp_path: Path,
) -> None:
    """技能执行结果超过内联长度限制时会落盘缓存到 .blade/skill_results/
    （host/skills/use_service.py）——同样是平台自己写的、可重新生成的缓存，
    物理上也落在沙盒顶层。用过这类技能的会话不能因为这个缓存目录被 .blade
    保留名检测误伤、整个导出失败。
    """
    session_root = tmp_path / "session"
    session_root.mkdir()
    session_root.joinpath("notes.md").write_text("real content", encoding="utf-8")
    cache_dir = session_root / ".blade" / "skill_results"
    cache_dir.mkdir(parents=True)
    cache_dir.joinpath("some-skill-tool-abcd1234.json").write_text(
        '{"large": "result"}', encoding="utf-8"
    )

    data = _export_zip_bytes(session_root, "session", {})

    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        names = zf.namelist()
    assert any(n.endswith("notes.md") for n in names)
    assert not any("skill_results" in n for n in names), "技能结果缓存不应打进导出包"


def test_export_rejects_sandbox_top_level_session_metadata_collision(
    tmp_path: Path,
) -> None:
    """会话工作区顶层如果自己有一个叫 session_metadata.json 的文件，会跟
    导出末尾平台写入的清单文件 <root>/session_metadata.json 撞名——导入时
    这个名字会被无条件当成平台清单跳过，用户的同名文件就从工作区里消失了。
    """
    session_root = tmp_path / "session"
    session_root.mkdir()
    (session_root / "session_metadata.json").write_text(
        '{"real": "user file"}', encoding="utf-8"
    )

    with pytest.raises(HTTPException, match="session_metadata.json") as exc_info:
        _export_zip_bytes(session_root, "session", {})
    assert exc_info.value.status_code == 400


def test_build_archived_session_input_returns_none_when_snapshot_not_required(
    tmp_path: Path,
) -> None:
    """草稿/普通对话导出本来就不保证完整技能快照（尽力打包）。归档标记了
    solution_snapshot_required=False 时，导入阶段发现快照缺失不该硬失败——
    应该当成"没有归档 Solution"处理，让 create_session 走它自己的正常初始化，
    而不是让本该总能导入成功的轻量导出，变成导出不报错、导入才报错。
    """
    missing_skill_dir = tmp_path / "missing-skills"

    result = _session_import_export._build_archived_session_input(
        object(),
        "app-dev",
        None,
        missing_skill_dir,
        required=False,
    )

    assert result is None


def test_build_archived_session_input_raises_when_snapshot_required(
    tmp_path: Path,
) -> None:
    """项目会话导出、或者没有 solution_snapshot_required 字段的老归档
    （默认按严格处理），缺技能快照时必须继续报错拒绝导入，不能悄悄丢用户
    的运行环境。
    """
    missing_skill_dir = tmp_path / "missing-skills"

    with pytest.raises(HTTPException, match="缺少会话 Skill 快照"):
        _session_import_export._build_archived_session_input(
            object(),
            "app-dev",
            None,
            missing_skill_dir,
        )


def _hub_setup_snapshot(org: str, name: str) -> dict:
    return {
        "solution_identity": {
            "solution_id": f"{org}/{name}",
            "source_ref": {"source": "hub", "org": org, "name": name},
        }
    }


def test_load_archived_session_solution_returns_none_for_hub_ref_when_not_required(
    tmp_path: Path,
) -> None:
    """`is_project_session=False` 的导出未必都是内置 Solution——理论上一个
    没挂项目的会话也可能挂着 Hub Solution。归档声明了 Hub Solution 但缺
    `.blade/session-solution/` 快照时，非强制模式不该在这里就报错，得留给
    调用方按"没有归档 Solution"继续处理。
    """
    missing_snapshot_dir = tmp_path / "missing-session-solution"

    result = _session_import_export._load_archived_session_solution(
        None,
        "myorg/my-solution",
        missing_snapshot_dir,
        _hub_setup_snapshot("myorg", "my-solution"),
        required=False,
    )

    assert result is None


def test_load_archived_session_solution_raises_for_hub_ref_when_required(
    tmp_path: Path,
) -> None:
    """强制模式（项目会话，或没有 solution_snapshot_required 字段的老归档）
    下，Hub Solution 缺快照必须继续报错，不能悄悄放行。
    """
    missing_snapshot_dir = tmp_path / "missing-session-solution"

    with pytest.raises(HTTPException, match="缺少 Solution 快照"):
        _session_import_export._load_archived_session_solution(
            None,
            "myorg/my-solution",
            missing_snapshot_dir,
            _hub_setup_snapshot("myorg", "my-solution"),
        )


def _builtin_setup_snapshot(name: str) -> dict:
    return {
        "solution_identity": {
            "solution_id": name,
            "source_ref": {"source": "builtin", "name": name},
        }
    }


class _RaisingLoadSolutionEngine:
    """快照目录存在，但加载时发现内容不完整/损坏——草稿/普通对话的尽力打包
    导出会跳过读不到的文件，产出这种"目录在但缺东西"的归档很正常。
    """

    def load_solution_snapshot(self, _package_name, _snapshot_dir, **_kwargs):
        raise SolutionLoadError("solution.yaml 缺少必填字段")


def test_load_archived_session_solution_returns_none_when_snapshot_corrupt_and_not_required(
    tmp_path: Path,
) -> None:
    """快照目录存在但加载失败时，非强制模式不该硬拒整个导入，得让调用方按
    "没有归档 Solution" 继续处理（走全新初始化）。
    """
    snapshot_dir = tmp_path / "session-solution"
    snapshot_dir.mkdir()
    snapshot_dir.joinpath("solution.yaml").write_text(
        "id: app-dev\n", encoding="utf-8"
    )

    result = _session_import_export._load_archived_session_solution(
        _RaisingLoadSolutionEngine(),
        "app-dev",
        snapshot_dir,
        _builtin_setup_snapshot("app-dev"),
        required=False,
    )

    assert result is None


def test_load_archived_session_solution_raises_when_snapshot_corrupt_and_required(
    tmp_path: Path,
) -> None:
    """强制模式（项目会话，或没有 solution_snapshot_required 字段的老归档）
    下，快照存在但加载失败必须继续报错，不能悄悄放行——而且要原样抛出底层
    异常，不能包装成新消息：项目导入自己的 _load_project_session_solution_input
    会捕获这些异常类型转成它自己场景下的提示，这里改了消息就等于绕开了那层
    包装（PR #1730 里真的踩过：改成新消息后，项目导入的回归测试断言的错误
    文案就对不上了）。
    """
    snapshot_dir = tmp_path / "session-solution"
    snapshot_dir.mkdir()
    snapshot_dir.joinpath("solution.yaml").write_text(
        "id: app-dev\n", encoding="utf-8"
    )

    with pytest.raises(SolutionLoadError, match="solution.yaml 缺少必填字段"):
        _session_import_export._load_archived_session_solution(
            _RaisingLoadSolutionEngine(),
            "app-dev",
            snapshot_dir,
            _builtin_setup_snapshot("app-dev"),
        )


def _fake_solution_requiring_local_skill(solution_id: str) -> SimpleNamespace:
    """最小化的 Solution 替身：角色要求一个本地技能 my-skill，用来验证
    技能快照目录存在但内容不完整时的检测逻辑。"""
    role = SimpleNamespace(
        setup_dir=Path("/nonexistent"),
        private_skills_enabled=False,
        local_skills=("my-skill",),
        imported_skills=(),
    )
    return SimpleNamespace(
        id=solution_id,
        ref=BuiltinSolutionRef(name=solution_id),
        imported_skills=(),
        role=lambda _biz_role_id: role,
    )


def test_build_archived_session_input_returns_none_when_skill_snapshot_partial_and_not_required(
    tmp_path: Path,
) -> None:
    """技能快照目录存在，但缺了 Solution 角色要求的技能文件（比如尽力打包
    导出跳过了一个读不到/损坏的 SKILL.md）。create_session() 自己也会校验，
    但那时已经把这份不完整快照复制进了新会话才失败，为时已晚——非强制模式
    下必须提前发现，当成"没有归档 Solution"处理，不能原样恢复这份残缺快照。
    """
    skill_dir = tmp_path / "session-skills"
    skill_dir.mkdir()
    # 故意不创建 my-skill/SKILL.md，模拟快照不完整

    result = _session_import_export._build_archived_session_input(
        _fake_solution_requiring_local_skill("app-dev"),
        "app-dev",
        _builtin_setup_snapshot("app-dev"),
        skill_dir,
        required=False,
    )

    assert result is None


def test_build_archived_session_input_skips_completeness_check_when_required(
    tmp_path: Path,
) -> None:
    """required=True 时不做这层内容完整性预检——校验交给 create_session()
    自己完成，它读取的是真实加载出来的 Solution。这里传一个不支持 .role()
    的轻量替身，如果 required=True 也去调用校验就会直接报错，用来确认这条
    路径确实被跳过了。
    """
    skill_dir = tmp_path / "session-skills"
    skill_dir.mkdir()

    result = _session_import_export._build_archived_session_input(
        SimpleNamespace(id="app-dev", ref=BuiltinSolutionRef(name="app-dev")),
        "app-dev",
        _builtin_setup_snapshot("app-dev"),
        skill_dir,
    )

    assert isinstance(result, CreateFromSessionSnapshot)


def test_build_response_streams_and_sets_download_headers(tmp_path: Path) -> None:
    session_root = tmp_path / "0521-resp"
    (session_root / "workspace").mkdir(parents=True)
    (session_root / "workspace" / "a.txt").write_text("a", encoding="utf-8")

    response = build_session_export_response(_FakeEngine(session_root), "0521-resp")

    assert response.media_type == "application/zip"
    assert "attachment" in response.headers["content-disposition"]
    # 流式响应不预先缓冲整包，因此不带 Content-Length
    assert "content-length" not in response.headers


@pytest.mark.asyncio
async def test_export_does_not_leak_sibling_session_directories(
    tmp_path: Path,
) -> None:
    """会话的沙盒目录和其他会话共享同一个用户 workspace 根目录时，
    导出只应打包这次会话自己的沙盒目录，不能把兄弟会话的历史项目也带出去。
    """
    shared_workspace_root = tmp_path / "智能助手工作空间"
    current_sandbox = shared_workspace_root / "current-session"
    current_sandbox.mkdir(parents=True)
    current_sandbox.joinpath("notes.md").write_text("mine", encoding="utf-8")

    other_session_sandbox = shared_workspace_root / "other-session"
    other_session_sandbox.mkdir(parents=True)
    other_session_sandbox.joinpath("secret.txt").write_text(
        "not mine", encoding="utf-8"
    )

    response = build_session_export_response(
        _FakeEngine(current_sandbox), "current-session"
    )
    data = b"".join([chunk async for chunk in response.body_iterator])

    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        names = zf.namelist()

    assert any(n.endswith("notes.md") for n in names)
    assert not any("other-session" in n for n in names), (
        "不应打包不相关的兄弟会话目录"
    )
    assert not any("secret.txt" in n for n in names)


@pytest.mark.asyncio
async def test_draft_session_export_does_not_require_solution_snapshot(
    tmp_path: Path,
) -> None:
    """草稿和普通对话会话虽然也挂了内置 Solution，但不属于任何项目
    （调用方不传 is_project_session），导出不应因技能快照缺失而失败——
    只应把缺失的快照跳过，工作区内容仍然正常打包。
    """
    session_root = tmp_path / "draft-session"
    session_root.mkdir()
    session_root.joinpath("notes.md").write_text("draft", encoding="utf-8")

    response = build_session_export_response(
        _SolutionSessionEngine(session_root), "draft-session"
    )
    data = b"".join([chunk async for chunk in response.body_iterator])

    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        names = zf.namelist()
    assert any(n.endswith("notes.md") for n in names)
    assert not any("session-skills" in n for n in names)


@pytest.mark.asyncio
async def test_draft_session_export_never_calls_solution_snapshot_lookup(
    tmp_path: Path,
) -> None:
    """真实引擎的 get_session_solution_snapshot() 一旦快照缺失/损坏就直接抛
    CorruptedSessionError（不是返回 None）。草稿/普通对话导出如果仍然调用它，
    快照有问题时会被这个硬失败挡住，违背"降级为尽力打包"的初衷——所以非项目
    会话根本不应该调用这个方法。
    """
    session_root = tmp_path / "draft-session"
    session_root.mkdir()
    session_root.joinpath("notes.md").write_text("draft", encoding="utf-8")

    response = build_session_export_response(
        _RaisingSolutionSessionEngine(session_root), "draft-session"
    )
    data = b"".join([chunk async for chunk in response.body_iterator])

    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        names = zf.namelist()
    assert any(n.endswith("notes.md") for n in names)


@pytest.mark.asyncio
async def test_project_session_export_requires_solution_snapshot(
    tmp_path: Path,
) -> None:
    """调用方判定会话挂在某个项目下（is_project_session=True）时，
    技能快照缺失必须直接报错，不能悄悄产出一个残缺的包。

    这个校验在 build_session_export_response 内部（构造 StreamingResponse
    之前）就已经完成——调用本身直接抛 HTTPException，而不是等到消费
    响应体的字节流才报错（那样 200 响应头已经发出去了，客户端只会看到
    下载中断，看不到报错原因）。
    """
    session_root = tmp_path / "project-session"
    session_root.mkdir()

    with pytest.raises(HTTPException, match="运行快照目录不存在") as exc_info:
        build_session_export_response(
            _SolutionSessionEngine(session_root),
            "project-session",
            is_project_session=True,
        )
    assert exc_info.value.status_code == 400


@pytest.mark.asyncio
async def test_export_then_import_round_trips_workspace_and_metadata_separately(
    tmp_path: Path,
) -> None:
    """导出产出的 zip 用导入代码路径拿回去：工作区文件应落在新会话的沙盒目录
    本身（不多套一层也不少一层），.blade/ 下的运行期元数据（如会话历史）
    应落在 blade_meta_dir()，两棵树不能混——混了会既污染工作区文件，又让
    运行中的会话读不到真正该在 blade_meta_dir() 的历史记录。
    """
    source_sandbox = tmp_path / "source-workspace" / "session-a"
    source_sandbox.mkdir(parents=True)
    source_sandbox.joinpath("notes.md").write_text("hello", encoding="utf-8")

    source_engine = _FakeEngine(source_sandbox)
    source_history_dir = (
        source_engine.session_manager.blade_meta_dir("session-a") / "history"
    )
    source_history_dir.mkdir(parents=True, exist_ok=True)
    import base64
    import shutil
    from PIL import Image
    from blade_agent.host.sessions.history import JsonlHistoryStore
    from blade_agent.host.sessions.image_assets import ImageAssetStore

    raw = io.BytesIO()
    Image.new("RGB", (40, 20), "red").save(raw, "PNG")
    source_assets = ImageAssetStore(source_sandbox, source_history_dir)
    part = source_assets.put(raw.getvalue())
    JsonlHistoryStore(source_sandbox, history_dir=source_history_dir, local_writes=True).append(
        {"kind": "message", "message": {"role": "user", "content": [part]}}
    )

    export_response = build_session_export_response(source_engine, "session-a")
    zip_bytes = b"".join([chunk async for chunk in export_response.body_iterator])
    zip_path = tmp_path / "session-a.zip"
    zip_path.write_bytes(zip_bytes)

    target_sandbox = tmp_path / "target-workspace" / "session-b"
    target_skill_root = tmp_path / "target-runtime" / "session-b" / "skills"
    target_metadata_root = tmp_path / "target-runtime" / "session-b" / ".blade"

    class _ImportSessionManager:
        def sandbox_skill_root(self, _session_id: str) -> Path:
            return target_skill_root

        def blade_meta_dir(self, _session_id: str) -> Path:
            return target_metadata_root

        def import_history(self, session_id, history, *, children, assets):
            # Emulate the explicit Go import boundary. Read paths must never
            # perform this conversion. The Go operation has lock tests.
            assert session_id == "session-b"
            history_dir = target_metadata_root / "history"
            for relative, stream in assets.items():
                target = history_dir / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                with target.open("wb") as output:
                    shutil.copyfileobj(stream, output)
            image_store = ImageAssetStore(target_sandbox, history_dir)
            converted = [image_store.externalize(json.loads(line)) for line in history.read().splitlines() if line]
            (history_dir / "session.jsonl").write_text(
                "".join(json.dumps(entry) + "\n" for entry in converted)
            )
            assert not children


    class _ImportSkillRegistry:
        def invalidate_session_skills(self, _skill_root: Path) -> None:
            pass

    class _ImportEngine:
        session_manager = _ImportSessionManager()
        skill_registry = _ImportSkillRegistry()

        def get_session_sandbox(self, _session_id: str) -> Path:
            return target_sandbox

        def create_session(self, _intent, **_kwargs):
            return "session-b"

    result = import_session_zip(_ImportEngine(), zip_path, user_id="user-1")

    assert result["session_id"] == "session-b"
    assert (target_sandbox / "notes.md").read_text() == "hello"
    assert not (target_sandbox / ".blade").exists(), "元数据不应混进沙盒工作区"
    # The archive is self-contained: neither the original session nor its
    # runtime metadata may be consulted when displaying/sending imported images.
    shutil.rmtree(source_sandbox)
    shutil.rmtree(source_history_dir.parent)
    target_history = target_metadata_root / "history"
    imported = JsonlHistoryStore(target_sandbox, history_dir=target_history, local_writes=True)
    url = imported.entries()[0]["message"]["content"][0]["image_url"]["url"]
    assert url.startswith("/api/sessions/session-b/media/")
    asset_id = url.rsplit("/", 1)[1]
    assert (target_history / "media" / asset_id).read_bytes() == raw.getvalue()
    assert (target_history / "media" / f"{asset_id}.preview").is_file()
    restored_wire = ImageAssetStore(target_sandbox, target_history).wire_url(url)
    assert base64.b64decode(restored_wire.split(",", 1)[1]) == raw.getvalue()


def test_import_does_not_overwrite_fresh_setup_with_stale_archived_metadata(
    tmp_path: Path,
) -> None:
    """归档里 .blade/session-solution/ 存在但 .blade/session-skills/ 缺失、且
    快照非强制（solution_snapshot_required: false）时，_build_archived_session_input
    会退回"不用归档快照"，create_session 改用 imported_solution_id 全新初始化。
    这种情况下不能再把归档里原始的 session-setup.json / session-solution/ 复制
    进新会话的 blade_meta_dir()——那会覆盖掉 create_session 刚写好的、跟实际
    运行的全新技能快照相匹配的元数据，导致元数据和实际状态对不上。
    """
    zip_path = tmp_path / "best-effort-session.zip"
    with zipfile.ZipFile(zip_path, "w") as zf:
        zf.writestr(
            "session/session_metadata.json",
            '{"archive_layout":"flat","solution_id":"app-dev",'
            '"solution_snapshot_required":false}',
        )
        zf.writestr(
            "session/.blade/session-setup.json",
            '{"solution_identity":{"solution_id":"app-dev",'
            '"source_ref":{"source":"builtin","name":"app-dev"}}}',
        )
        zf.writestr("session/.blade/session-solution/solution.yaml", "id: app-dev\n")
        zf.writestr("session/notes.md", "workspace content")

    target_sandbox = tmp_path / "target-workspace" / "session-fresh"
    target_metadata_root = tmp_path / "target-runtime" / "session-fresh" / ".blade"

    class _ImportSessionManager:
        def blade_meta_dir(self, _session_id: str) -> Path:
            return target_metadata_root

    class _ImportEngine:
        session_manager = _ImportSessionManager()

        def get_session_sandbox(self, _session_id: str) -> Path:
            return target_sandbox

        def load_solution_snapshot(self, _package_name, _snapshot_dir, **_kwargs):
            # 归档里 session-solution/ 存在，_load_archived_session_solution 会
            # 走到这里加载"归档声明的 Solution"本身——返回什么不重要，重要的是
            # 后面因为缺技能快照、非强制模式，最终不会被采用。
            return object()

        def create_session(self, _intent, **_kwargs):
            # 模拟 create_session 正常初始化时会为新会话写好自己的 session-setup.json。
            target_metadata_root.mkdir(parents=True, exist_ok=True)
            (target_metadata_root / "session-setup.json").write_text(
                '{"solution_identity":{"solution_id":"app-dev-FRESH"}}',
                encoding="utf-8",
            )
            return "session-fresh"

    import_session_zip(_ImportEngine(), zip_path, user_id="user-1")

    assert (target_sandbox / "notes.md").read_text() == "workspace content"
    assert (
        target_metadata_root / "session-setup.json"
    ).read_text() == '{"solution_identity":{"solution_id":"app-dev-FRESH"}}', (
        "不能被归档里的旧 session-setup.json 覆盖"
    )
    assert not (target_metadata_root / "session-solution").exists(), (
        "归档里没被采用的 Solution 快照不该落进新会话的元数据目录"
    )


def test_import_flattens_legacy_nested_workspace_directory(tmp_path: Path) -> None:
    """本 PR 之前导出的旧包，工作区内容整体嵌套在 workspace/ 子目录下；
    导入时应展平回沙盒根目录，不能让文件多套一层、用户还得手动找。
    """
    legacy_zip_path = tmp_path / "legacy-session.zip"
    with zipfile.ZipFile(legacy_zip_path, "w") as zf:
        zf.writestr("session/session_metadata.json", "{}")
        zf.writestr("session/workspace/notes.md", "legacy content")
        zf.writestr("session/workspace/nested/deep.txt", "deep legacy content")

    target_sandbox = tmp_path / "target-workspace" / "session-legacy"

    class _ImportEngine:
        session_manager = _FakeSessionManager(tmp_path / "unused-skills", tmp_path / "unused-blade")

        def get_session_sandbox(self, _session_id: str) -> Path:
            return target_sandbox

        def create_session(self, _intent, **_kwargs):
            return "session-legacy"

    import_session_zip(_ImportEngine(), legacy_zip_path, user_id="user-1")

    assert (target_sandbox / "notes.md").read_text() == "legacy content"
    assert (
        target_sandbox / "nested" / "deep.txt"
    ).read_text() == "deep legacy content"
    assert not (target_sandbox / "workspace").exists()


def test_import_flattens_legacy_archive_with_runtime_state_sibling(
    tmp_path: Path,
) -> None:
    """更早期版本的归档里，workspace/ 旁边可能还并列一个 .runtime/ 运行期
    状态目录（早于 .blade 元数据路由改造）。这个目录不能让"是否清一色在
    workspace/ 前缀下"的旧版嵌套判断失效——不然这种归档会被误判成新版扁平
    布局，导入时漏掉展平，workspace 下的内容多套一层目录。.runtime/ 本身是
    纯运行期状态，没有对应的恢复位置，导入时应该跳过而不是被盲目按
    workspace/ 前缀切片、切出乱码路径。
    """
    legacy_zip_path = tmp_path / "legacy-with-runtime.zip"
    with zipfile.ZipFile(legacy_zip_path, "w") as zf:
        zf.writestr("session/session_metadata.json", "{}")
        zf.writestr("session/workspace/notes.md", "legacy content")
        zf.writestr("session/.runtime/state.json", '{"stale": true}')

    target_sandbox = tmp_path / "target-workspace" / "session-legacy-runtime"

    class _ImportEngine:
        session_manager = _FakeSessionManager(
            tmp_path / "unused-skills", tmp_path / "unused-blade"
        )

        def get_session_sandbox(self, _session_id: str) -> Path:
            return target_sandbox

        def create_session(self, _intent, **_kwargs):
            return "session-legacy-runtime"

    import_session_zip(_ImportEngine(), legacy_zip_path, user_id="user-1")

    assert (target_sandbox / "notes.md").read_text() == "legacy content"
    assert not (target_sandbox / "workspace").exists()
    assert not (target_sandbox / ".runtime").exists()
    assert not any(target_sandbox.rglob("*runtime*"))


def test_import_preserves_real_runtime_named_content_in_flat_archive(
    tmp_path: Path,
) -> None:
    """新版扁平归档（archive_layout: "flat"）里，当前导出代码根本不会往
    .runtime/ 写平台数据——如果用户工作区自己就有一个叫 .runtime 的文件/
    目录，那是真实用户内容，导入时必须正常还原，不能被当成旧版归档的运行期
    状态跳过丢弃。
    """
    zip_path = tmp_path / "flat-with-runtime.zip"
    with zipfile.ZipFile(zip_path, "w") as zf:
        zf.writestr(
            "session/session_metadata.json", '{"archive_layout": "flat"}'
        )
        zf.writestr("session/.runtime/user-notes.md", "real user content")

    target_sandbox = tmp_path / "target-workspace" / "session-flat-runtime"

    class _ImportEngine:
        session_manager = _FakeSessionManager(
            tmp_path / "unused-skills", tmp_path / "unused-blade"
        )

        def get_session_sandbox(self, _session_id: str) -> Path:
            return target_sandbox

        def create_session(self, _intent, **_kwargs):
            return "session-flat-runtime"

    import_session_zip(_ImportEngine(), zip_path, user_id="user-1")

    assert (
        target_sandbox / ".runtime" / "user-notes.md"
    ).read_text() == "real user content"


def test_import_does_not_flatten_workspace_when_it_is_real_project_content(
    tmp_path: Path,
) -> None:
    """新版导出如果工作区里本来就有一个叫 workspace 的项目子目录（和其他
    文件并列），不能被误判成旧版嵌套结构而整层展平掉。
    """
    zip_path = tmp_path / "new-session.zip"
    with zipfile.ZipFile(zip_path, "w") as zf:
        zf.writestr("session/session_metadata.json", "{}")
        zf.writestr("session/README.md", "top level file")
        zf.writestr("session/workspace/inner.txt", "a real subfolder named workspace")

    target_sandbox = tmp_path / "target-workspace" / "session-new"

    class _ImportEngine:
        session_manager = _FakeSessionManager(tmp_path / "unused-skills", tmp_path / "unused-blade")

        def get_session_sandbox(self, _session_id: str) -> Path:
            return target_sandbox

        def create_session(self, _intent, **_kwargs):
            return "session-new"

    import_session_zip(_ImportEngine(), zip_path, user_id="user-1")

    assert (target_sandbox / "README.md").read_text() == "top level file"
    assert (
        target_sandbox / "workspace" / "inner.txt"
    ).read_text() == "a real subfolder named workspace"


def test_import_trusts_flat_layout_marker_even_when_workspace_is_the_only_content(
    tmp_path: Path,
) -> None:
    """新版导出如果项目的全部内容恰好都在一个叫 workspace 的顶层目录下
    （没有其他文件旁证），单靠内容形状猜测会误判成旧版嵌套结构而被展平。
    归档里的 `archive_layout: "flat"` 标记应该让导入直接信任新布局，
    不再去猜。
    """
    zip_path = tmp_path / "new-session.zip"
    with zipfile.ZipFile(zip_path, "w") as zf:
        zf.writestr(
            "session/session_metadata.json", '{"archive_layout": "flat"}'
        )
        zf.writestr("session/workspace/inner.txt", "only a workspace subfolder")

    target_sandbox = tmp_path / "target-workspace" / "session-new"

    class _ImportEngine:
        session_manager = _FakeSessionManager(tmp_path / "unused-skills", tmp_path / "unused-blade")

        def get_session_sandbox(self, _session_id: str) -> Path:
            return target_sandbox

        def create_session(self, _intent, **_kwargs):
            return "session-new"

    import_session_zip(_ImportEngine(), zip_path, user_id="user-1")

    assert (
        target_sandbox / "workspace" / "inner.txt"
    ).read_text() == "only a workspace subfolder"


def test_import_preserves_top_level_file_literally_named_workspace(
    tmp_path: Path,
) -> None:
    """项目顶层如果就有一个文件（不是目录）叫 workspace，旧的内容形状猜测
    会把它误判成旧版嵌套结构的空壳标记而整个跳过、丢掉这个文件。
    带 `archive_layout: "flat"` 标记的归档不应该丢它。
    """
    zip_path = tmp_path / "new-session.zip"
    with zipfile.ZipFile(zip_path, "w") as zf:
        zf.writestr(
            "session/session_metadata.json", '{"archive_layout": "flat"}'
        )
        zf.writestr("session/workspace", "a real file named workspace")

    target_sandbox = tmp_path / "target-workspace" / "session-new"

    class _ImportEngine:
        session_manager = _FakeSessionManager(tmp_path / "unused-skills", tmp_path / "unused-blade")

        def get_session_sandbox(self, _session_id: str) -> Path:
            return target_sandbox

        def create_session(self, _intent, **_kwargs):
            return "session-new"

    import_session_zip(_ImportEngine(), zip_path, user_id="user-1")

    assert (
        target_sandbox / "workspace"
    ).read_text() == "a real file named workspace"


def test_export_includes_frozen_session_skill_snapshot(tmp_path: Path) -> None:
    session_root = tmp_path / "0521-skills"
    (session_root / "workspace").mkdir(parents=True)
    skill_root = tmp_path / "runtime" / "skills"
    (skill_root / "org" / "review").mkdir(parents=True)
    (skill_root / "org" / "review" / "SKILL.md").write_text(
        "# archived",
        encoding="utf-8",
    )

    data = _export_zip_bytes(
        session_root,
        "0521-skills",
        {},
        skill_snapshot_root=skill_root,
    )

    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        assert (
            zf.read("0521-skills/.blade/session-skills/org/review/SKILL.md")
            == b"# archived"
        )


def test_export_includes_solution_metadata_from_separate_runtime_root(
    tmp_path: Path,
) -> None:
    session_root = tmp_path / "user-home" / "智能助手工作空间"
    session_root.mkdir(parents=True)
    metadata_root = tmp_path / "server-workspace" / "session-1" / ".blade"
    solution_snapshot = metadata_root / "session-solution"
    solution_snapshot.mkdir(parents=True)
    metadata_root.joinpath("session-setup.json").write_text(
        '{"solution_identity":{"solution_id":"org/demo"}}',
        encoding="utf-8",
    )
    solution_snapshot.joinpath("solution.yaml").write_text(
        "id: org/demo\n",
        encoding="utf-8",
    )

    data = _export_zip_bytes(
        session_root,
        "session-1",
        {},
        session_metadata_root=metadata_root,
    )

    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        assert zf.read("session-1/.blade/session-setup.json").startswith(
            b'{"solution_identity"'
        )
        assert (
            zf.read("session-1/.blade/session-solution/solution.yaml")
            == b"id: org/demo\n"
        )


def test_required_snapshot_root_cannot_be_missing(tmp_path: Path) -> None:
    session_root = tmp_path / "session"
    session_root.mkdir()

    with pytest.raises(HTTPException, match="运行快照目录不存在") as exc_info:
        _prepare_session_export(
            session_root,
            "session",
            skill_snapshot_root=tmp_path / "missing-skills",
            require_solution_snapshot=True,
        )
    assert exc_info.value.status_code == 400


def test_required_snapshot_file_cannot_be_silently_skipped(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session_root = tmp_path / "session"
    session_root.mkdir()
    skill_root = tmp_path / "skills"
    skill_root.mkdir()
    blocked = skill_root / "SKILL.md"
    blocked.write_text("# blocked", encoding="utf-8")
    real_open = Path.open

    def fake_open(self: Path, *args, **kwargs):
        if self == blocked:
            raise PermissionError("blocked snapshot")
        return real_open(self, *args, **kwargs)

    monkeypatch.setattr(Path, "open", fake_open)

    # 文件列表收集（_prepare_session_export）只走 scandir/is_dir/is_file，不会
    # 真的打开文件，所以这里能顺利拿到文件列表；真正读取文件内容失败发生在
    # 实际流式打包（_iter_session_export_zip）阶段，属于打包期间的 I/O 竞态，
    # 没法在 _prepare_session_export 里提前校验掉，所以仍然是裸 RuntimeError。
    files_by_root, explicit_sources = _prepare_session_export(
        session_root,
        "session",
        skill_snapshot_root=skill_root,
        require_solution_snapshot=True,
    )

    with pytest.raises(RuntimeError, match="运行快照文件无法读取"):
        b"".join(
            _iter_session_export_zip(
                "session", {}, files_by_root, explicit_sources
            )
        )


def test_required_snapshot_tree_is_validated_before_streaming(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """_prepare_session_export 是普通函数不是生成器，文件树校验在构造
    StreamingResponse（也就是在拿到任何 zip 字节流之前）就已经跑完并可能
    报错——不需要像以前那样靠"consume 生成器的第一个 chunk"才能触发校验，
    调用本身就是校验。这样校验失败时 FastAPI 才能把 HTTPException 转成
    正常的错误响应，而不是让 200 响应头已经发出去之后再中断下载。
    """
    session_root = tmp_path / "session"
    session_root.mkdir()
    session_root.joinpath("workspace.txt").write_text("workspace", encoding="utf-8")
    skill_root = tmp_path / "skills"
    blocked_directory = skill_root / "blocked"
    blocked_directory.mkdir(parents=True)
    real_scandir = os.scandir

    def fake_scandir(path: os.PathLike[str] | str):
        if Path(path) == blocked_directory:
            raise PermissionError("blocked snapshot directory")
        return real_scandir(path)

    monkeypatch.setattr(_session_import_export.os, "scandir", fake_scandir)

    with pytest.raises(HTTPException, match="运行快照无法读取") as exc_info:
        _prepare_session_export(
            session_root,
            "session",
            skill_snapshot_root=skill_root,
            require_solution_snapshot=True,
        )
    assert exc_info.value.status_code == 400


def test_preview_ignores_malformed_retired_config(tmp_path: Path) -> None:
    import io
    import zipfile
    from fastapi import UploadFile
    from blade_agent.server.routes._session_import_export import preview_session_import

    for path in ("session/.agent/scenario/config.json", "session/workspace/.agent/scenario/config.json"):
        content = io.BytesIO()
        with zipfile.ZipFile(content, "w") as archive:
            archive.writestr("session/session_metadata.json", '{"intent":"old archive"}')
            archive.writestr(path, "not valid JSON")
        content.seek(0)
        result = preview_session_import(UploadFile(filename="legacy.zip", file=content))
        assert result["scenario"] is None
