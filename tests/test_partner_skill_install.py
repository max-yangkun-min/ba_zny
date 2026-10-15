from __future__ import annotations

import asyncio
import json
import os
import queue
import shutil
import subprocess
import threading
import uuid
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from blade_agent.host.skills import (
    PartnerSkillInstallRequest,
    PartnerSkillValidationError,
    SkillRegistry,
    install_partner_skill,
)
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_user_db
from auth_test_utils import get_current_auth_harness
from tests._helpers import make_skill_disk_path


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


@pytest.mark.process
@pytest.mark.asyncio
async def test_skill_upload_delivers_public_raw_command_and_sdk_recovers_once(
    tmp_path, monkeypatch,
):
    """Real upload -> Go endpoint -> public subscription -> actual SDK reducer."""

    root = Path(__file__).resolve().parents[1]
    binary = tmp_path / "server.test"
    build = await asyncio.to_thread(subprocess.run, [
        "go", "test", "-c", "-buildvcs=false", "-o", str(binary), "./internal/server",
    ], cwd=root / "ba", capture_output=True, text=True, timeout=120)
    assert build.returncode == 0, build.stdout + build.stderr
    client = await asyncio.to_thread(_make_client, tmp_path)
    engine = get_engine()
    user_id, username = await asyncio.to_thread(_create_user)
    sid = await asyncio.to_thread(engine.create_session, "upload commands", session_id="session01", user_id=user_id)
    async def endpoint(test, **extra):
        output = tmp_path / f"{uuid.uuid4().hex}.json"
        result = await asyncio.to_thread(subprocess.run, [str(binary), "-test.run", f"^{test}$"],
            env={**os.environ, "BLADE_HISTORY_PARITY_WORKSPACE": str(tmp_path / "workspace"),
                 "BLADE_HISTORY_PARITY_SESSION": sid, "BLADE_HISTORY_PARITY_USER": user_id,
                 "BLADE_HISTORY_PARITY_OUTPUT": str(output), **extra},
            capture_output=True, text=True, timeout=30)
        assert result.returncode == 0, result.stdout + result.stderr
        return json.loads(await asyncio.to_thread(output.read_text))

    async def upload(route, name):
        response = await asyncio.to_thread(client.post, f"/api/sessions/{sid}/{route}",
            headers=_auth(user_id, username), json=_request(name=name).model_dump())
        assert response.status_code == 200, response.text
        history = await asyncio.to_thread(engine.get_messages, sid)
        assert len(history) in {1, 2}
        assert all(record["kind"] == "tool_bridge" for record in history)
        return history[-1]["id"]

    async def delivery(after):
        data = await endpoint("TestRunnerLogFixtureEndpoint",
            BLADE_HISTORY_PARITY_LOG_REQUEST=json.dumps({"session_id": sid, "include_context": True, "after_log_seq": after}))
        records = data["records"]
        return [{"session_id": sid, "events": [{"type": "log:record", "log_seq": record["log_seq"], "payload": {"kind": record["kind"], "events": record["events"]}} for record in records]}], records[-1]["log_seq"]

    first_id = await upload("skills/install", "partner/first")
    live, first_cursor = await delivery(0)
    second_id = await upload("skills:upload", "partner/second")
    assert first_id != second_id
    reconnect, _ = await delivery(first_cursor)
    assert not any(first_id in json.dumps(batch) for batch in reconnect)

    commands = await endpoint("TestHistoryTurnCommandsFixtureEndpoint")
    turns = await endpoint("TestHistoryTurnsFixtureEndpoint")
    assert [command["delivery_id"] for command in commands] == [first_id, second_id]
    assert turns["turns"] == []  # Standalone commands intentionally have no display owner.
    artifact = tmp_path / "upload-command-parity.json"
    artifact.write_text(json.dumps({"live": live, "reconnect": reconnect, "commands": commands, "turns": turns}))
    sdk = await asyncio.to_thread(subprocess.run, ["pnpm", "--dir", str(root / "web/packages/agent-client"),
        "exec", "vitest", "run", "tests/history-pagination.test.ts", "-t", "actual upload command"],
        env={**os.environ, "BLADE_UPLOAD_COMMAND_PARITY": str(artifact)},
        capture_output=True, text=True, timeout=120)
    assert sdk.returncode == 0, sdk.stdout + sdk.stderr


async def _fake_session_runtime(*_args: object) -> object:
    return object()


def _auth(
    auth_harness_or_user_id="u1",
    user_id: str | None = None,
    username: str = "tester",
) -> dict[str, str]:
    if hasattr(auth_harness_or_user_id, "issue_token"):
        harness = auth_harness_or_user_id
        resolved_user_id = user_id or "u1"
        resolved_username = username
    else:
        harness = get_current_auth_harness()
        resolved_user_id = str(auth_harness_or_user_id)
        resolved_username = user_id or username
    token = harness.issue_token(sub=resolved_user_id, preferred_username=resolved_username)
    return {"Authorization": f"Bearer {token}"}


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace)
    return TestClient(app)


def _create_user(*, username: str = "tester") -> tuple[str, str]:
    user = get_user_db().ensure_casdoor_user(username, username)
    return user.id, user.username


def _request(
    *,
    name: str = "partner/demo",
    files: list[dict[str, str]] | None = None,
) -> PartnerSkillInstallRequest:
    return PartnerSkillInstallRequest(
        name=name,
        files=files
        or [
            {
                "path": "SKILL.md",
                "content": "---\nname: partner/demo\ndescription: 演示技能\n---\nbody\n",
            }
        ],
    )


@pytest.mark.parametrize("route", ["skills:upload", "skills/install"])
@pytest.mark.parametrize("push_fails", [False, True])
def test_sandbox_skill_upload_publishes_before_success(
    tmp_path: Path, monkeypatch, route: str, push_fails: bool,
) -> None:
    import io
    import tarfile
    from unittest.mock import AsyncMock

    from blade_agent.host.sandbox.sandbox_service_provider import SandboxServiceProvider
    from blade_agent.server.routes import skills

    client = _make_client(tmp_path)
    engine = get_engine()
    user_id, username = _create_user()
    sid = engine.create_session("BSS upload", user_id=user_id)
    skill_root = engine.session_manager.sandbox_skill_root(sid)
    rpc = SimpleNamespace(
        reconcile_session_skills=AsyncMock(return_value=SimpleNamespace(needs_push=True)),
        push_session_skills=AsyncMock(side_effect=RuntimeError("BSS unavailable") if push_fails else None),
    )
    provider = SandboxServiceProvider(rpc, user_id=user_id, session_id=sid, session_skill_root=skill_root)
    monkeypatch.setattr(
        engine.skill_use_service._kernel, "_runtime_resolver",
        lambda _: SimpleNamespace(sandbox=SimpleNamespace(provider=provider)),
    )
    monkeypatch.setattr(
        skills, "get_session_runtime_index",
        lambda: SimpleNamespace(get=lambda _: SimpleNamespace(runtime_type="sandbox")),
    )
    emitted = AsyncMock()
    monkeypatch.setattr(engine.chat, "emit_partner_skill_installed", emitted)
    response = client.post(
        f"/api/sessions/{sid}/{route}", headers=_auth(user_id, username),
        json=_request().model_dump(),
    )
    assert response.status_code == (503 if push_fails else 200), response.text
    rpc.push_session_skills.assert_awaited_once()
    if push_fails:
        emitted.assert_not_called()
    else:
        with tarfile.open(fileobj=io.BytesIO(rpc.push_session_skills.await_args.args[2])) as archive:
            assert b"body" in archive.extractfile("partner/demo/SKILL.md").read()
        emitted.assert_awaited_once()


@pytest.mark.asyncio
async def test_resource_change_publishes_session_skill_files(tmp_path: Path, monkeypatch) -> None:
    import io
    import tarfile
    from unittest.mock import AsyncMock

    from blade_agent.host.sandbox.sandbox_service_provider import SandboxServiceProvider

    _make_client(tmp_path)
    engine = get_engine()
    user_id, _ = _create_user()
    sid = engine.create_session("BSS resource sync", user_id=user_id)
    root = engine.session_manager.sandbox_skill_root(sid)
    rpc = SimpleNamespace(
        reconcile_session_skills=AsyncMock(return_value=SimpleNamespace(needs_push=True)),
        push_session_skills=AsyncMock(),
    )
    provider = SandboxServiceProvider(rpc, user_id=user_id, session_id=sid, session_skill_root=root)
    monkeypatch.setattr(
        engine.skill_use_service._kernel, "_runtime_resolver",
        lambda _: SimpleNamespace(sandbox=SimpleNamespace(provider=provider)),
    )
    path = root / "resource-audit" / "SKILL.md"
    path.parent.mkdir()
    path.write_text("resource skill published")
    await engine.resources._on_change(sid, "workflows", "audit", "installed-new")
    with tarfile.open(fileobj=io.BytesIO(rpc.push_session_skills.await_args.args[2])) as archive:
        assert archive.extractfile("resource-audit/SKILL.md").read() == b"resource skill published"


def test_skill_editor_create_and_reset_publish_updated_tree(tmp_path: Path, monkeypatch) -> None:
    import io
    import tarfile
    from unittest.mock import AsyncMock

    from blade_agent.host.sandbox.sandbox_service_provider import SandboxServiceProvider

    client = _make_client(tmp_path)
    engine = get_engine()
    user_id, username = _create_user()
    sid = engine.create_session("BSS Skill editor", user_id=user_id)
    source = engine.get_session_sandbox(sid) / "skill_data"
    source.mkdir()
    md = source / "SKILL.md"
    md.write_text("---\nname: editor-audit\ndescription: audit\n---\nFIRST\n")
    rpc = SimpleNamespace(
        reconcile_session_skills=AsyncMock(return_value=SimpleNamespace(needs_push=True)),
        push_session_skills=AsyncMock(),
    )
    providers = {}

    def runtime(session):
        if session not in providers:
            providers[session] = SandboxServiceProvider(
                rpc, user_id=user_id, session_id=session,
                session_skill_root=engine.session_manager.sandbox_skill_root(session),
            )
        return SimpleNamespace(sandbox=SimpleNamespace(provider=providers[session]))

    monkeypatch.setattr(engine.skill_use_service._kernel, "_runtime_resolver", runtime)
    response = client.post(
        f"/api/sessions/{sid}/create-skill-test-session", json={}, headers=_auth(user_id, username),
    )
    assert response.status_code == 200, response.text
    test = response.json()["test_session_id"]
    with tarfile.open(fileobj=io.BytesIO(rpc.push_session_skills.await_args.args[2])) as archive:
        assert b"FIRST" in archive.extractfile("editor-audit/SKILL.md").read()
    md.write_text(md.read_text().replace("FIRST", "UPDATED"))
    # This suite's offline history writer only implements upload records;
    # history reset has its own runner tests. Keep this case on file delivery.
    monkeypatch.setattr(engine.session_manager, "reset_history", lambda _: None)
    response = client.post(
        f"/api/sessions/{test}/reset-skill-test", json={"source_session_id": sid},
        headers=_auth(user_id, username),
    )
    assert response.status_code == 200 and response.json()["success"], response.text
    with tarfile.open(fileobj=io.BytesIO(rpc.push_session_skills.await_args.args[2])) as archive:
        assert b"UPDATED" in archive.extractfile("editor-audit/SKILL.md").read()


def test_install_partner_skill_rejects_invalid_name(tmp_path: Path) -> None:
    skill_root = tmp_path / "skills"

    try:
        install_partner_skill(
            skill_root,
            _request(name="partner-demo"),
        )
    except PartnerSkillValidationError as exc:
        assert str(exc) == "Skill name must match ^[a-z0-9-]+/[a-z0-9-]+$"
    else:
        raise AssertionError("expected PartnerSkillValidationError")


def test_install_partner_skill_rejects_missing_skill_md(tmp_path: Path) -> None:
    skill_root = tmp_path / "skills"

    try:
        install_partner_skill(
            skill_root,
            _request(files=[{"path": "tools.py", "content": "print('hi')\n"}]),
        )
    except PartnerSkillValidationError as exc:
        assert str(exc) == "Skill files must include SKILL.md"
    else:
        raise AssertionError("expected PartnerSkillValidationError")


def test_install_partner_skill_rejects_parent_traversal(tmp_path: Path) -> None:
    skill_root = tmp_path / "skills"

    try:
        install_partner_skill(
            skill_root,
            _request(
                files=[
                    {
                        "path": "SKILL.md",
                        "content": "---\nname: partner/demo\n---\nbody\n",
                    },
                    {"path": "../escape.txt", "content": "nope\n"},
                ]
            ),
        )
    except PartnerSkillValidationError as exc:
        assert str(exc) == "Skill file path cannot contain '..'"
    else:
        raise AssertionError("expected PartnerSkillValidationError")


def test_install_partner_skill_rejects_absolute_path(tmp_path: Path) -> None:
    skill_root = tmp_path / "skills"

    try:
        install_partner_skill(
            skill_root,
            _request(
                files=[
                    {
                        "path": "SKILL.md",
                        "content": "---\nname: partner/demo\n---\nbody\n",
                    },
                    {"path": "/tmp/escape.txt", "content": "nope\n"},
                ]
            ),
        )
    except PartnerSkillValidationError as exc:
        assert str(exc) == "Skill file path must be relative"
    else:
        raise AssertionError("expected PartnerSkillValidationError")


def test_install_partner_skill_writes_files_and_overwrites_idempotently(tmp_path: Path) -> None:
    skill_root = tmp_path / "skills"

    first = install_partner_skill(
        skill_root,
        _request(
            files=[
                {
                    "path": "SKILL.md",
                    "content": "---\nname: partner/demo\ndescription: 第一版\n---\nbody\n",
                },
                {"path": "scripts/run.py", "content": "print('v1')\n"},
            ]
        ),
    )

    skill_dir = skill_root / make_skill_disk_path("partner", "demo")
    assert first.overwritten is False
    assert first.file_count == 2
    assert first.skill_dir == str(skill_dir.resolve())
    assert (skill_dir / "SKILL.md").read_text(encoding="utf-8").startswith("---\nname: partner/demo")
    assert (skill_dir / "scripts" / "run.py").read_text(encoding="utf-8") == "print('v1')\n"

    second = install_partner_skill(
        skill_root,
        _request(
            files=[
                {
                    "path": "SKILL.md",
                    "content": "---\nname: partner/demo\ndescription: 第二版\n---\nbody2\n",
                },
                {"path": "tools.py", "content": "def main():\n    return 'v2'\n"},
            ]
        ),
    )

    assert second.overwritten is True
    assert second.file_count == 2
    assert not (skill_dir / "scripts" / "run.py").exists()
    assert (skill_dir / "tools.py").read_text(encoding="utf-8") == "def main():\n    return 'v2'\n"
    assert "第二版" in (skill_dir / "SKILL.md").read_text(encoding="utf-8")


def test_install_partner_skill_preserves_existing_on_mid_write_failure(tmp_path: Path) -> None:
    """路径冲突（a 与 a/b.txt）会触发中途写失败；既有 skill 目录必须完整保留。"""
    skill_root = tmp_path / "skills"

    install_partner_skill(
        skill_root,
        _request(
            files=[
                {"path": "SKILL.md", "content": "# v1\n"},
                {"path": "keep.txt", "content": "original\n"},
            ]
        ),
    )

    skill_dir = skill_root / make_skill_disk_path("partner", "demo")
    assert (skill_dir / "keep.txt").read_text(encoding="utf-8") == "original\n"

    # 下一次 install 内部冲突（先写 a，再想写 a/b.txt）
    try:
        install_partner_skill(
            skill_root,
            _request(
                files=[
                    {"path": "SKILL.md", "content": "# v2\n"},
                    {"path": "a", "content": "file\n"},
                    {"path": "a/b.txt", "content": "nested\n"},
                ]
            ),
        )
    except PartnerSkillValidationError:
        pass
    else:
        raise AssertionError("expected PartnerSkillValidationError for path conflict")

    # 既有 skill 必须完好无损
    assert (skill_dir / "SKILL.md").read_text(encoding="utf-8") == "# v1\n"
    assert (skill_dir / "keep.txt").read_text(encoding="utf-8") == "original\n"
    # 临时 staging 目录也不应残留
    staging_candidates = list(
        (skill_root / "partner").glob(".demo.incoming*")
    )
    assert staging_candidates == []


def test_install_partner_skill_is_discoverable_via_get_session_skills(tmp_path: Path) -> None:
    builtin_dir = tmp_path / "builtin"
    builtin_dir.mkdir()
    skill_root = tmp_path / "skills"
    registry = SkillRegistry(registry_url="")

    install_partner_skill(
        skill_root,
        _request(
            files=[
                {
                    "path": "SKILL.md",
                    "content": "---\nname: 合作伙伴演示\ndescription: 合作伙伴技能\n---\nbody\n",
                }
            ]
        ),
    )

    session_skills = registry.get_session_skills(skill_root)

    assert [item.skill_id for item in session_skills] == ["partner/demo"]
    assert session_skills[0].display_name == "合作伙伴演示"


def test_install_skill_api_returns_422_for_invalid_name(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    user_id, username = _create_user()
    session_id = engine.create_session("partner install", user_id=user_id)

    response = client.post(
        f"/api/sessions/{session_id}/skills/install",
        headers=_auth(user_id, username),
        json={
            "name": "invalid-name",
            "files": [{"path": "SKILL.md", "content": "---\nname: bad\n---\nbody\n"}],
        },
    )

    assert response.status_code == 422
    assert response.json()["detail"] == "Skill name must match ^[a-z0-9-]+/[a-z0-9-]+$"


def test_install_skill_api_writes_files_and_persists_tool_bridge(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    user_id, username = _create_user()
    session_id = engine.create_session("partner install", user_id=user_id)
    skill_root = engine.session_manager.sandbox_skill_root(session_id)

    response = client.post(
        f"/api/sessions/{session_id}/skills/install",
        headers=_auth(user_id, username),
        json={
            "name": "partner/demo",
            "files": [
                {
                    "path": "SKILL.md",
                    "content": "---\nname: partner/demo\ndescription: 来自 API\n---\nbody\n",
                },
                {"path": "tools.py", "content": "def main():\n    return 'ok'\n"},
            ],
        },
    )

    assert response.status_code == 200
    assert response.json() == {
        "name": "partner/demo",
        "skill_dir": str(
            (skill_root / make_skill_disk_path("partner", "demo")).resolve()
        ),
        "file_count": 2,
        "overwritten": False,
    }
    assert (
        skill_root / make_skill_disk_path("partner", "demo") / "tools.py"
    ).read_text(encoding="utf-8") == "def main():\n    return 'ok'\n"

    session_skills = engine.skill_registry.get_session_skills(skill_root)
    assert "partner/demo" in [item.skill_id for item in session_skills]

    messages = engine.get_messages(session_id)
    assert len(messages) == 1
    assert messages[0]["kind"] == "tool_bridge"
    assert messages[0]["data"]["bridge"] == {
        "action": "installSkill",
        "payload": {"name": "partner/demo", "file_count": 2},
    }


@pytest.fixture
def strict_runner_history(monkeypatch):
    """Keep the real sync RPC/event-loop guard; mock only the HTTP service."""
    from blade_agent.server import runner_client

    clients = []

    def bind(engine):
        manager = engine.session_manager
        local_writer = manager._history_writer
        assert local_writer is not None
        state = SimpleNamespace(
            events=[], reads=[], writes=[], requests=[], record=None, fail=False,
            started=threading.Event(), release=threading.Event(), block=False,
        )

        def respond(request):
            assert request.url.path == "/api/internal/runner/history/write"
            assert request.headers["Authorization"] == "Bearer " + "11" * 32
            state.requests.append(request)
            state.started.set()
            if state.block:
                assert state.release.wait(timeout=5)
            if state.fail:
                return httpx.Response(503, json={"detail": "unavailable"})
            payload = json.loads(request.content)
            payload["write"]["record"]["id"] = "runner-delivery"
            receipt = local_writer(payload.pop("session_id"), "write", payload)
            state.record = receipt["record"]
            state.writes.append(threading.get_ident())
            return httpx.Response(200, json=receipt)

        monkeypatch.setattr(runner_client.service_auth, "_load_or_create_key", lambda: bytes.fromhex("11" * 32))
        monkeypatch.setattr(runner_client, "internal_client", lambda **kwargs: httpx.Client(
            transport=httpx.MockTransport(respond), trust_env=False, **kwargs,
        ))
        remote = runner_client.RunnerInternalClient()
        clients.append(remote)
        manager.set_history_writer(lambda sid, op, payload: remote.request_sync(
            "history/" + op, {"session_id": sid, **payload}, timeout=None,
        ))
        get_history = manager.history_store

        def observe_history(sid):
            try:
                asyncio.get_running_loop()
            except RuntimeError:
                on_loop = False
            else:
                on_loop = True
            state.reads.append((threading.get_ident(), on_loop))
            return get_history(sid)

        monkeypatch.setattr(manager, "history_store", observe_history)

        class Handler:
            def on_event(self, event):
                assert asyncio.get_running_loop().is_running()
                assert state.record is not None, "event preceded the durable receipt"
                state.events.append((threading.get_ident(), event))

        monkeypatch.setattr(engine, "_event_handler", Handler())
        return state

    yield bind
    for client in clients:
        asyncio.run(client.close())


@pytest.mark.parametrize("route", ["skills:upload", "skills/install"])
def test_skill_upload_uses_strict_runner_writer_and_emits_after_receipt(
    tmp_path, strict_runner_history, route,
):
    client = _make_client(tmp_path)
    engine = get_engine()
    user_id, username = _create_user()
    sid = engine.create_session("strict history upload", user_id=user_id)
    state = strict_runner_history(engine)

    response = client.post(
        f"/api/sessions/{sid}/{route}", headers=_auth(user_id, username),
        json=_request().model_dump(),
    )

    assert response.status_code == 200, response.text
    assert response.json()["name"] == "partner/demo"
    assert Path(response.json()["skill_dir"], "SKILL.md").is_file()
    assert len(state.requests) == len(state.writes) == len(state.events) == 1
    event_thread, event = state.events[0]
    assert all(not on_loop and thread != event_thread for thread, on_loop in state.reads)
    assert state.writes[0] != event_thread
    assert event.type == "loop:tool_bridge"
    assert event.session_id == sid
    assert event.payload == {
        "loop_name": "root", "delivery_id": "runner-delivery", **state.record["data"],
    }
    [message] = engine.get_messages(sid)
    assert message["kind"] == "tool_bridge"
    assert message["id"] == event.payload["delivery_id"]
    assert message["data"] == state.record["data"]


def test_skill_upload_does_not_emit_success_when_runner_write_fails(tmp_path, strict_runner_history):
    client = _make_client(tmp_path)
    engine = get_engine()
    user_id, username = _create_user()
    sid = engine.create_session("failed history upload", user_id=user_id)
    state = strict_runner_history(engine)
    state.fail = True

    with pytest.raises(httpx.HTTPStatusError):
        client.post(
            f"/api/sessions/{sid}/skills:upload", headers=_auth(user_id, username),
            json=_request().model_dump(),
        )
    assert not state.events
    assert state.record is None


@pytest.mark.asyncio
async def test_skill_upload_cancel_drains_write_and_emits_receipt_once(tmp_path, strict_runner_history):
    from blade_agent.server.routes.skills import _upload_session_skill

    await asyncio.to_thread(_make_client, tmp_path)
    engine = get_engine()
    user_id, _username = await asyncio.to_thread(_create_user)
    sid = await asyncio.to_thread(engine.create_session, "cancelled upload", user_id=user_id)
    state = strict_runner_history(engine)
    state.block = True
    owner_thread = threading.get_ident()
    task = asyncio.create_task(_upload_session_skill(sid, _request(), user_id, engine))
    try:
        assert await asyncio.to_thread(state.started.wait, 3)
        task.cancel()
        await asyncio.sleep(0)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done(), "producer left before the durable write finished"
        assert not state.events
        assert state.record is None
        state.release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        state.release.set()
        await asyncio.gather(task, return_exceptions=True)

    assert len(state.requests) == len(state.writes) == len(state.events) == 1
    event_thread, event = state.events[0]
    assert event_thread == owner_thread
    assert state.writes[0] != owner_thread
    assert event.payload["delivery_id"] == state.record["id"] == "runner-delivery"
    messages = await asyncio.to_thread(engine.get_messages, sid)
    assert [message["id"] for message in messages] == ["runner-delivery"]


def test_upload_skill_api_appears_in_session_skill_list(tmp_path: Path) -> None:
    """上传的 Skill 必须进入会话技能注册表，否则智能体感知不到（issue #1524）。"""
    client = _make_client(tmp_path)
    engine = get_engine()
    user_id, username = _create_user()
    session_id = engine.create_session("skill upload", user_id=user_id)
    headers = _auth(user_id, username)

    upload = client.post(
        f"/api/sessions/{session_id}/skills:upload",
        headers=headers,
        json={
            "name": "cli-chat-test/ping-skill",
            "files": [
                {
                    "path": "SKILL.md",
                    "content": (
                        "---\nname: cli-chat-test/ping-skill\n"
                        "description: 回复 pong\n---\npong\n"
                    ),
                }
            ],
        },
    )
    assert upload.status_code == 200

    listed = client.get(f"/api/sessions/{session_id}/skills", headers=headers)
    assert listed.status_code == 200
    assert "cli-chat-test/ping-skill" in [item["skill_id"] for item in listed.json()]


def test_upload_skill_serializes_with_builtin_solution_upgrade(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from blade_agent.host import _engine_session_state as session_state
    from blade_agent.server.routes.skills import _upload_session_skill

    _make_client(tmp_path)
    engine = get_engine()
    user_id, _username = _create_user()
    session_id = engine.create_session(
        "concurrent skill upload",
        user_id=user_id,
        solution_id="solution_generate",
        biz_role_id="default",
        defer_solution_init=True,
    )
    skill_root = engine.session_manager.sandbox_skill_root(session_id)
    manifest_path = skill_root / ".sources.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest.pop("builtin_solution_generation", None)
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    engine._session_local_solutions.pop(session_id, None)

    copy_finished = threading.Event()
    allow_upgrade = threading.Event()
    outcomes: queue.Queue[str] = queue.Queue()
    errors: queue.Queue[BaseException] = queue.Queue()
    real_copytree = shutil.copytree

    def blocking_copytree(src, dst, *args, **kwargs):
        result = real_copytree(src, dst, *args, **kwargs)
        if Path(src) == skill_root:
            copy_finished.set()
            if not allow_upgrade.wait(timeout=5):
                raise AssertionError("timed out waiting to finish built-in upgrade")
        return result

    real_mutation = engine.run_session_skill_mutation

    def observed_mutation(session_id, mutation, **kwargs):  # noqa: ANN001
        if threading.current_thread().name != "solution-upgrade":
            outcomes.put("upload-waiting-for-lock")
        return real_mutation(session_id, mutation, **kwargs)

    monkeypatch.setattr(engine, "run_session_skill_mutation", observed_mutation)
    monkeypatch.setattr(session_state.shutil, "copytree", blocking_copytree)

    def upgrade() -> None:
        try:
            engine.get_session_solution(session_id)
        except BaseException as exc:
            errors.put(exc)

    def upload() -> None:
        try:
            asyncio.run(
                _upload_session_skill(
                    session_id,
                    _request(name="user/race"),
                    user_id,
                    engine,
                )
            )
        except BaseException as exc:
            errors.put(exc)
        finally:
            outcomes.put("upload-finished")

    upgrade_thread = threading.Thread(target=upgrade, name="solution-upgrade")
    upload_thread = threading.Thread(target=upload, name="skill-upload")
    upgrade_thread.start()
    assert copy_finished.wait(timeout=5)
    upload_thread.start()
    first_upload_outcome = outcomes.get(timeout=5)
    allow_upgrade.set()
    upgrade_thread.join(timeout=5)
    upload_thread.join(timeout=5)

    assert first_upload_outcome == "upload-waiting-for-lock"
    assert not upgrade_thread.is_alive()
    assert not upload_thread.is_alive()
    assert errors.empty(), list(errors.queue)
    assert (skill_root / "user" / "race" / "SKILL.md").is_file()


@dataclass(frozen=True)
class _DaemonBinding:
    runtime_type: str = "daemon"
    daemon_id: str = "dmi_test"


class _DaemonRuntimeIndex:
    def get(self, session_id: str) -> _DaemonBinding:
        return _DaemonBinding()


def _upload_ping_skill(
    client: TestClient,
    session_id: str,
    headers: dict[str, str],
    *,
    body: str = "pong",
    name: str = "local/ping",
):
    return client.post(
        f"/api/sessions/{session_id}/skills:upload",
        headers=headers,
        json={
            "name": name,
            "files": [
                {
                    "path": "SKILL.md",
                    "content": f"---\nname: {name}\ndescription: 回复 pong\n---\n{body}\n",
                }
            ],
        },
    )


def test_upload_skill_syncs_to_daemon_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """「我的电脑」会话的技能副本在 daemon 上，上传必须一并送过去。"""
    from blade_agent.server.routes import skills as skills_routes

    client = _make_client(tmp_path)
    engine = get_engine()
    user_id, username = _create_user()
    session_id = engine.create_session("daemon upload", user_id=user_id)
    skill_root = engine.session_manager.sandbox_skill_root(session_id)
    synced: list[tuple[str, Path, Path]] = []

    async def _fake_sync(runtime, sid, root, skill_dir):
        synced.append((sid, root, skill_dir))

    monkeypatch.setattr(
        skills_routes, "get_session_runtime_index", lambda: _DaemonRuntimeIndex()
    )
    monkeypatch.setattr(skills_routes, "session_runtime", _fake_session_runtime)
    monkeypatch.setattr(skills_routes, "sync_daemon_session_skill", _fake_sync)

    headers = _auth(user_id, username)
    response = _upload_ping_skill(client, session_id, headers)

    assert response.status_code == 200
    assert synced == [
        (session_id, skill_root, skill_root / make_skill_disk_path("local", "ping"))
    ]
    listed = client.get(f"/api/sessions/{session_id}/skills", headers=headers)
    assert "local/ping" in [item["skill_id"] for item in listed.json()]


def test_upload_skill_in_plugin_namespace_does_not_sync_to_daemon(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A session upload cannot bypass the plugin namespace daemon exclusion."""
    from blade_agent.server.routes import skills as skills_routes

    client = _make_client(tmp_path)
    engine = get_engine()
    user_id, username = _create_user()
    session_id = engine.create_session("daemon upload", user_id=user_id)
    engine.resources.plugin_skill_names = lambda _sid: {"demo"}
    synced = False

    async def _fake_sync(*_args):
        nonlocal synced
        synced = True

    monkeypatch.setattr(
        skills_routes, "get_session_runtime_index", lambda: _DaemonRuntimeIndex()
    )
    monkeypatch.setattr(skills_routes, "session_runtime", _fake_session_runtime)
    monkeypatch.setattr(skills_routes, "sync_daemon_session_skill", _fake_sync)

    response = _upload_ping_skill(
        client, session_id, _auth(user_id, username), name="demo/greet"
    )

    assert response.status_code == 200
    assert not synced


def test_upload_skill_reports_daemon_sync_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """同步不到「我的电脑」时如实报错，并说清技能已在服务端。"""
    from blade_agent.server.routes import skills as skills_routes

    client = _make_client(tmp_path)
    engine = get_engine()
    user_id, username = _create_user()
    session_id = engine.create_session("daemon upload", user_id=user_id)

    async def _failing_sync(runtime, sid, root, skill_dir):
        raise HTTPException(409, "daemon「我的电脑」当前离线，请先启动")

    monkeypatch.setattr(
        skills_routes, "get_session_runtime_index", lambda: _DaemonRuntimeIndex()
    )
    monkeypatch.setattr(skills_routes, "session_runtime", _fake_session_runtime)
    monkeypatch.setattr(skills_routes, "sync_daemon_session_skill", _failing_sync)

    response = _upload_ping_skill(client, session_id, _auth(user_id, username))

    assert response.status_code == 409
    assert "同步到「我的电脑」失败" in response.json()["detail"]
    assert "当前离线" in response.json()["detail"]


def test_upload_skill_reports_daemon_disconnect(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """传输中途掉线抛的是 DaemonDisconnected，也要给出可操作的提示而不是 500。"""
    from blade_agent.server.daemon_registry import DaemonDisconnected
    from blade_agent.server.routes import skills as skills_routes

    client = _make_client(tmp_path)
    engine = get_engine()
    user_id, username = _create_user()
    session_id = engine.create_session("daemon upload", user_id=user_id)

    async def _disconnecting_sync(runtime, sid, root, skill_dir):
        raise DaemonDisconnected("daemon RPC timeout: write_file")

    monkeypatch.setattr(
        skills_routes, "get_session_runtime_index", lambda: _DaemonRuntimeIndex()
    )
    monkeypatch.setattr(skills_routes, "session_runtime", _fake_session_runtime)
    monkeypatch.setattr(
        skills_routes, "sync_daemon_session_skill", _disconnecting_sync
    )

    response = _upload_ping_skill(client, session_id, _auth(user_id, username))

    assert response.status_code == 409
    detail = response.json()["detail"]
    assert "技能已上传到服务端" in detail
    assert "daemon RPC timeout" in detail


def test_session_skills_ignore_upload_staging_dirs(tmp_path: Path) -> None:
    """上传中间目录不能被当成技能列出来，否则会暴露半成品。"""
    builtin_dir = tmp_path / "builtin"
    builtin_dir.mkdir()
    skill_root = tmp_path / "skills"
    registry = SkillRegistry(registry_url="")

    install_partner_skill(
        skill_root,
        _request(files=[{"path": "SKILL.md", "content": "---\nname: partner/demo\n---\nok\n"}]),
    )
    # 模拟正在写入的上传事务：SKILL.md 已落盘，其余文件还没到
    staging = skill_root / "partner" / ".demo.incoming.abc123"
    staging.mkdir(parents=True)
    (staging / "SKILL.md").write_text(
        "---\nname: partner/demo\ndescription: 半成品\n---\n", encoding="utf-8"
    )

    listed = registry.get_session_skills(skill_root)

    assert [item.skill_id for item in listed] == ["partner/demo"]
    assert all(".demo.incoming" not in item.dir_name for item in listed)
