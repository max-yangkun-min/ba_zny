from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest

from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_user_db
from tests._helpers.history import bind_offline_history


def _context_parity_entries() -> list[dict[str, Any]]:
    """Small input history used as the real session-history oracle below."""
    return [
        {
            "id": "context-100",
            "kind": "context",
            "loop_name": "root",
            "parent_id": None,
            "timestamp": "2026-08-21T08:00:00+00:00",
            "source": {
                "kind": "agent-instructions",
                "form": "instructions",
                "key": "parity-instructions",
                "version": 1,
                "data": {"internal_path": "/workspace/AGENTS.md"},
            },
            "message": {"role": "user", "content": "model-only instructions"},
            "data": {
                "contribution_name": "agent-instructions",
                "order": 100,
                "revision": "sha256:instructions",
                "action": "published",
                "reason": "initial",
                "supersedes_entry_id": None,
                "display": {
                    "title": "项目说明",
                    "summary": "已读取项目说明",
                    "sources": [{"scope": "workspace", "adopted": True}],
                },
            },
        },
        {
            "id": "context-200",
            "kind": "context",
            "loop_name": "root",
            "parent_id": "context-100",
            "timestamp": "2026-08-21T08:00:01+00:00",
            "source": {
                "kind": "skill-catalog",
                "form": "catalog",
                "key": "parity-skills",
                "version": 1,
            },
            "message": {"role": "user", "content": "model-only skill catalog"},
            "data": {
                "contribution_name": "skill-catalog",
                "order": 200,
                "revision": "sha256:skills",
                "action": "retained",
                "reason": "",
                "supersedes_entry_id": None,
                "display": {
                    "title": "可用能力",
                    "summary": "能力保持不变",
                    "sources": [],
                },
            },
        },
        {
            "id": "context-300",
            "kind": "context",
            "loop_name": "root",
            "parent_id": "context-200",
            "timestamp": "2026-08-21T08:00:02+00:00",
            "source": {
                "kind": "runtime-context",
                "form": "snapshot",
                "key": "parity-runtime",
                "version": 1,
            },
            "message": {"role": "user", "content": "model-only runtime snapshot"},
            "data": {
                "contribution_name": "runtime-context",
                "order": 300,
                "revision": "sha256:runtime",
                "action": "removed",
                "reason": "removed",
                "supersedes_entry_id": None,
                "display": {
                    "title": "当前工作环境",
                    "summary": "环境已移除",
                    "sources": [],
                },
            },
        },
        {
            "id": "user-400",
            "kind": "message",
            "loop_name": "root",
            "parent_id": "context-300",
            "timestamp": "2026-08-21T08:00:03+00:00",
            "message": {"role": "user", "content": "继续处理"},
        },
    ]


def _prepare_parity_history(
    workspace: Path,
    skills: Path,
    *,
    user_id: str,
    session_id: str,
    intent: str,
    entries: list[dict[str, Any]],
) -> tuple[Any, str, Any]:
    """Write real fixture JSONL without requiring a live runner service.

    The test writer supplies the same on-disk history to the Go REST handler
    and to the SDK projection fixture.
    Async tests run this synchronous setup in a worker thread.
    """
    workspace.mkdir()
    skills.mkdir()
    create_app(workspace=workspace)
    engine = get_engine()
    bind_offline_history(engine.session_manager)
    get_user_db().ensure_casdoor_user(user_id, user_id)
    session_id = engine.create_session(intent, session_id=session_id, user_id=user_id)
    history_store = engine.session_manager.history_store(session_id)
    for entry in entries:
        history_store.append(entry)
    return engine, session_id, history_store


@pytest.mark.process
@pytest.mark.usefixtures("offline_model_metadata")
def test_turns_locate_window_matches_python_handler(tmp_path: Path) -> None:
    """Go 的定位窗口必须与 Python handler 逐字段一致（#2865）。

    定位的切片与 404/409/400 校验从 Python 搬进了 Go。搬移最容易出的错是「看起来
    能用」但边界不同：limit 被误加上、next_before 取了别的轮、错误码拼错。这里对同一个
    真实会话快照分别跑两侧 handler，直接比响应体。

    Python 迁移前输出已冻结为 turns_locate.json，避免删除路由后失去行为参照。
    """
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    user_id = "turns-parity-user"
    asset_refs = [{"topic_id": "topic-parity", "path": "reports/季度总结.txt"}]
    entries = []
    parent = ""
    frozen_pages = json.loads(
        (
            Path(__file__).resolve().parents[1]
            / "ba/internal/server/testdata/turns_locate.json"
        ).read_text(encoding="utf-8")
    )
    for index in range(8):
        role = "user" if index % 2 == 0 else "assistant"
        entry = {
            "id": f"turn-{index}",
            "timestamp": frozen_pages["all"]["turns"][index]["started_at"],
            "parent_id": parent,
            "kind": "message",
            "loop_name": "root",
            "message": {"role": role, "content": f"消息 {index}"},
        }
        if index in (1, 6):
            entry["message"]["topic_asset_refs"] = asset_refs
        elif index in (2, 3):
            entry["message"]["topic_asset_refs"] = None
        elif index in (4, 5):
            entry["message"]["topic_asset_refs"] = []
        entries.append(entry)
        parent = entry["id"]
    _, session_id, history_store = _prepare_parity_history(
        workspace,
        skills,
        user_id=user_id,
        session_id="turns-parity-session",
        intent="turns parity",
        entries=entries,
    )

    turn_ids = [turn["turn_id"] for turn in frozen_pages["all"]["turns"]]
    assert len(turn_ids) >= 4

    repo_root = Path(__file__).resolve().parents[1]
    anchor = turn_ids[1]
    cases = {
        "all": "",
        "page": "?limit=2",
        "locate": f"?from_entry_id={anchor}",
        "locate_ignores_limit": f"?limit=1&from_entry_id={anchor}",
    }

    for name, query in cases.items():
        go_output = tmp_path / f"go-turns-{name}.json"
        go_result = subprocess.run(
            [
                "go",
                "test",
                "./internal/server",
                "-run",
                "^TestHistoryTurnsFixtureEndpoint$",
                "-count=1",
                "-v",
            ],
            cwd=repo_root / "ba",
            env={
                **os.environ,
                "GOWORK": "off",
                "BLADE_HISTORY_PARITY_WORKSPACE": str(workspace),
                "BLADE_HISTORY_PARITY_SESSION": session_id,
                "BLADE_HISTORY_PARITY_USER": user_id,
                "BLADE_HISTORY_PARITY_OUTPUT": str(go_output),
                "BLADE_HISTORY_PARITY_QUERY": query,
            },
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        assert go_result.returncode == 0, go_result.stdout + "\n" + go_result.stderr
        assert go_output.is_file(), go_result.stdout + "\n" + go_result.stderr
        go_page = json.loads(go_output.read_text(encoding="utf-8"))

        expected = json.loads(
            (repo_root / "ba/internal/server/testdata/turns_locate.json").read_text(
                encoding="utf-8"
            )
        )[name]

        assert go_page == expected, f"{name}: Go 与 Python 响应不一致"

        if name == "locate":
            assert [turn["turn_id"] for turn in go_page["turns"]] == turn_ids[1:]
            assert go_page["next_before"] == anchor


@pytest.mark.process
@pytest.mark.usefixtures("offline_model_metadata")
@pytest.mark.asyncio
async def test_routed_context_raw_event_matches_history_projection(
    tmp_path: Path,
) -> None:
    """Compare Go REST turns with routed Go durable log snapshots in the SDK."""
    if shutil.which("pnpm") is None:
        pytest.skip("cross-language parity requires pnpm; CI runs it in validate-web")

    forwarded: list[tuple[str, dict[str, Any], str]] = []

    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    user_id = "context-parity-user"
    engine, session_id, _ = await asyncio.to_thread(
        _prepare_parity_history, workspace, skills, user_id=user_id,
        session_id="context-parity-session", intent="context parity",
        entries=_context_parity_entries(),
    )

    expected_history = await asyncio.to_thread(engine.get_messages, session_id)
    go_history_path = tmp_path / "go-messages.json"
    repo_root = Path(__file__).resolve().parents[1]
    go_result = await asyncio.to_thread(
        subprocess.run,
        [
            "go",
            "test",
            "./internal/server",
            "-run",
            "^TestHistoryMessagesFixtureEndpoint$",
            "-count=1",
            "-v",
        ],
        cwd=repo_root / "ba",
        env={
            **os.environ,
            "GOWORK": "off",
            "BLADE_HISTORY_PARITY_WORKSPACE": str(workspace),
            "BLADE_HISTORY_PARITY_SESSION": session_id,
            "BLADE_HISTORY_PARITY_USER": user_id,
            "BLADE_HISTORY_PARITY_OUTPUT": str(go_history_path),
        },
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert go_result.returncode == 0, go_result.stdout + "\n" + go_result.stderr
    assert go_history_path.is_file(), go_result.stdout + "\n" + go_result.stderr
    rest_history = json.loads(go_history_path.read_text(encoding="utf-8"))
    assert rest_history == expected_history

    fixture_env = {
        **os.environ,
        "GOWORK": "off",
        "BLADE_HISTORY_PARITY_WORKSPACE": str(workspace),
        "BLADE_HISTORY_PARITY_SESSION": session_id,
        "BLADE_HISTORY_PARITY_USER": user_id,
    }
    turns_path = tmp_path / "go-turns.json"
    log_path = tmp_path / "go-log.json"
    for test, output in (
        ("TestHistoryTurnsFixtureEndpoint", turns_path),
        ("TestRunnerLogFixtureEndpoint", log_path),
    ):
        result = await asyncio.to_thread(
            subprocess.run,
            ["go", "test", "./internal/server", "-run", f"^{test}$", "-count=1"],
            cwd=repo_root / "ba",
            env={
                **fixture_env,
                "BLADE_HISTORY_PARITY_OUTPUT": str(output),
                "BLADE_HISTORY_PARITY_LOG_REQUEST": json.dumps(
                    {"session_id": session_id, "include_context": True}
                ),
            },
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        assert result.returncode == 0, result.stdout + "\n" + result.stderr
    rest_turns = json.loads(turns_path.read_text(encoding="utf-8"))["turns"]
    events = []
    for record in json.loads(log_path.read_text(encoding="utf-8"))["records"]:
        events.append({
            "type": "log:record", "log_seq": record["log_seq"],
            "payload": {key: value for key, value in record.items() if key != "log_seq"},
        })
    assert len(events) >= 3
    artifact_batches = [
        {"session_id": session_id, "events": events[:2]},
        {"session_id": session_id, "events": events[2:]},
    ]
    artifact_path = tmp_path / "context-parity-artifact.json"
    artifact_path.write_text(
        json.dumps({"rest_turns": rest_turns, "live_batches": artifact_batches}, ensure_ascii=False),
        encoding="utf-8",
    )
    from blade_agent.server.socketio_bridge import BusinessSocket, decode

    transport = BusinessSocket()

    async def capture(record):
        args = decode(record["args"])
        forwarded.append((record["event"], args[0], record["to"]))

    transport.append = capture
    try:
        for envelope in artifact_batches:
            await transport.emit("turn:events", envelope, to="sid-1")
    finally:
        await transport.client.aclose()
    assert forwarded == [
        ("turn:events", envelope, "sid-1") for envelope in artifact_batches
    ]
    sdk_result = await asyncio.to_thread(
        subprocess.run,
        [
            "pnpm",
            "run",
            "test:context-parity",
        ],
        cwd=repo_root / "web" / "packages" / "agent-client",
        env={**os.environ, "BLADE_CONTEXT_PARITY_ARTIFACT": str(artifact_path)},
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert sdk_result.returncode == 0, sdk_result.stdout + "\n" + sdk_result.stderr

