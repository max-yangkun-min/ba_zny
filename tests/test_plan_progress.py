"""Tests for plan progress helper functions and tracker behavior."""

import asyncio
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.events import Event
from blade_agent.host.orchestrator.plan_progress import PlanProgressTracker
from blade_agent.host.orchestrator.tasks import (
    assign_step_ids,
    extract_plan_yaml_from_history_entries,
    load_tasks_from_plan_yaml,
    validate_plan_yaml,
)


class TestAssignStepIds:
    def test_assign_step_ids_empty_returns_empty(self):
        steps: list[dict] = []
        assert assign_step_ids(steps) == []

    def test_assign_step_ids_single_layer(self):
        steps = [{"label": "step 1"}, {"label": "step 2"}, {"label": "step 3"}]
        result = assign_step_ids(steps)
        assert [step["id"] for step in result] == ["1", "2", "3"]

    def test_assign_step_ids_nested_steps(self):
        steps = [
            {
                "label": "parent 1",
                "children": [
                    {"label": "child 1.1"},
                    {"label": "child 1.2"},
                ],
            },
            {"label": "parent 2", "children": [{"label": "child 2.1"}]},
        ]

        result = assign_step_ids(steps)
        assert result[0]["id"] == "1"
        assert result[0]["children"][0]["id"] == "1.1"
        assert result[0]["children"][1]["id"] == "1.2"
        assert result[1]["id"] == "2"
        assert result[1]["children"][0]["id"] == "2.1"

    def test_assign_step_ids_idempotent_for_existing_ids(self):
        steps = [
            {
                "id": "1",
                "label": "parent",
                "children": [{"id": "1.1", "label": "child"}],
            },
            {"id": "2", "label": "next"},
        ]
        result = assign_step_ids(steps)
        assert result[0]["id"] == "1"
        assert result[0]["children"][0]["id"] == "1.1"
        assert result[1]["id"] == "2"

    def test_assign_step_ids_skips_non_dict_elements(self):
        steps = [
            "not-a-dict",
            {"label": "step 1"},
            2,
            {
                "label": "parent",
                "children": ["bad-child", {"label": "child"}],
            },
        ]

        result = assign_step_ids(steps)
        assert isinstance(result, list)
        assert "id" not in result[0]
        assert result[1]["id"] == "2"
        assert not isinstance(result[2], dict)  # int element unchanged
        assert result[3]["id"] == "4"
        assert "id" not in result[3]["children"][0]
        assert result[3]["children"][1]["id"] == "4.2"


class TestValidatePlanYamlStatus:
    def test_validate_plan_yaml_legal_status_values(self):
        data = {
            "title": "title",
            "objective": "objective",
            "steps": [
                {"label": "pending step", "status": "pending"},
                {"label": "running step", "status": "running"},
                {"label": "done step", "status": "done"},
                {"label": "failed step", "status": "failed"},
            ],
        }
        assert validate_plan_yaml(data) == []

    def test_validate_plan_yaml_illegal_status_value(self):
        data = {
            "title": "title",
            "objective": "objective",
            "steps": [{"label": "invalid status", "status": "broken"}],
        }
        errors = validate_plan_yaml(data)
        assert any("必须是 pending、running、done、failed 之一" in error for error in errors)

    def test_validate_plan_yaml_missing_status_is_optional(self):
        data = {
            "title": "title",
            "objective": "objective",
            "steps": [{"label": "no status"}],
        }
        assert validate_plan_yaml(data) == []


def test_plan_progress_module_imports_from_host_package() -> None:
    repo_root = Path(__file__).resolve().parents[1]
    env = os.environ.copy()
    env["PYTHONPATH"] = os.pathsep.join(
        [
            str(repo_root / "core" / "src"),
            str(repo_root / "host" / "src"),
        ]
    )

    result = subprocess.run(
        [sys.executable, "-c", "import blade_agent.host.orchestrator.plan_progress"],
        cwd=repo_root,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 0, result.stderr or result.stdout


def test_load_tasks_from_plan_yaml_maps_running_to_in_progress() -> None:
    tasks = load_tasks_from_plan_yaml(
        "title: demo\nobjective: ship it\nsteps:\n  - label: first step\n    status: running\n"
    )

    assert tasks == [
        {
            "id": "1",
            "goal": "first step",
            "skills": [],
            "depends_on": [],
            "status": "in_progress",
            "result_summary": "",
            "number": "1",
        }
    ]


def test_extract_plan_yaml_from_history_entries_prefers_plan_status_snapshot() -> None:
    plan_yaml = extract_plan_yaml_from_history_entries(
        [
            {
                "kind": "message",
                "message": {
                    "role": "assistant",
                    "tool_calls": [
                        {
                            "id": "call-1",
                            "function": {
                                "name": "Write",
                                "arguments": '{"file_path":"PLAN.yaml","content":"title: old"}',
                            },
                        }
                    ],
                },
            },
            {
                "kind": "message",
                "message": {"role": "tool", "tool_call_id": "call-1", "content": "ok"},
            },
            {
                "kind": "plan_status",
                "data": {"plan_yaml": "title: new", "statuses": {"1": "done"}},
            },
        ]
    )

    assert plan_yaml == "title: new"


def test_extract_plan_yaml_from_history_entries_replays_replace_mode_edit_path() -> None:
    plan_yaml = extract_plan_yaml_from_history_entries(
        [
            {
                "kind": "message",
                "message": {
                    "role": "assistant",
                    "tool_calls": [
                        {
                            "id": "call-1",
                            "function": {
                                "name": "Write",
                                "arguments": json.dumps(
                                    {
                                        "file_path": "PLAN.yaml",
                                        "content": "title: demo\nobjective: old\nsteps: []\n",
                                    }
                                ),
                            },
                        },
                        {
                            "id": "call-2",
                            "function": {
                                "name": "Edit",
                                "arguments": json.dumps(
                                    {
                                        "path": "PLAN.yaml",
                                        "edits": [
                                            {"old_text": "objective: old", "new_text": "objective: new"}
                                        ],
                                    }
                                ),
                            },
                        },
                    ],
                },
            },
            {
                "kind": "message",
                "message": {"role": "tool", "tool_call_id": "call-1", "content": "ok"},
            },
            {
                "kind": "message",
                "message": {"role": "tool", "tool_call_id": "call-2", "content": "ok"},
            },
        ]
    )

    assert plan_yaml == "title: demo\nobjective: new\nsteps: []\n"


def test_extract_plan_yaml_from_history_entries_replays_fuzzy_replace_mode_edit() -> None:
    plan_yaml = extract_plan_yaml_from_history_entries(
        [
            {
                "kind": "message",
                "message": {
                    "role": "assistant",
                    "tool_calls": [
                        {
                            "id": "call-1",
                            "function": {
                                "name": "Write",
                                "arguments": json.dumps(
                                    {
                                        "file_path": "PLAN.yaml",
                                        "content": "title: demo\nobjective: ship it\nsteps:\n    - label: old\n",
                                    }
                                ),
                            },
                        },
                        {
                            "id": "call-2",
                            "function": {
                                "name": "Edit",
                                "arguments": json.dumps(
                                    {
                                        "path": "PLAN.yaml",
                                        "edits": [
                                            {
                                                "old_text": "steps:\n  - label: old",
                                                "new_text": "steps:\n    - label: new",
                                            }
                                        ],
                                    }
                                ),
                            },
                        },
                    ],
                },
            },
            {
                "kind": "message",
                "message": {"role": "tool", "tool_call_id": "call-1", "content": "ok"},
            },
            {
                "kind": "message",
                "message": {"role": "tool", "tool_call_id": "call-2", "content": "ok"},
            },
        ]
    )

    assert plan_yaml == "title: demo\nobjective: ship it\nsteps:\n    - label: new\n"


def test_extract_plan_yaml_from_history_entries_replays_legacy_edit_file_path() -> None:
    plan_yaml = extract_plan_yaml_from_history_entries(
        [
            {
                "kind": "message",
                "message": {
                    "role": "assistant",
                    "tool_calls": [
                        {
                            "id": "call-1",
                            "function": {
                                "name": "Write",
                                "arguments": json.dumps(
                                    {
                                        "file_path": "PLAN.yaml",
                                        "content": "title: demo\nobjective: old\nsteps: []\n",
                                    }
                                ),
                            },
                        },
                        {
                            "id": "call-2",
                            "function": {
                                "name": "Edit",
                                "arguments": json.dumps(
                                    {
                                        "file_path": "PLAN.yaml",
                                        "old_string": "objective: old",
                                        "new_string": "objective: new",
                                    }
                                ),
                            },
                        },
                    ],
                },
            },
            {
                "kind": "message",
                "message": {"role": "tool", "tool_call_id": "call-1", "content": "ok"},
            },
            {
                "kind": "message",
                "message": {"role": "tool", "tool_call_id": "call-2", "content": "ok"},
            },
        ]
    )

    assert plan_yaml == "title: demo\nobjective: new\nsteps: []\n"


class _CollectingHandler:
    def __init__(self) -> None:
        self.events: list[Event] = []

    def on_event(self, event: Event) -> None:
        self.events.append(event)


class _RecordingHistoryStore:
    def __init__(self) -> None:
        self.entries: list[dict] = []

    def append(self, entry: dict, *, branch_tip: str | None = None) -> str:
        del branch_tip
        self.entries.append(entry)
        return str(len(self.entries))


def _tracker_conversation(*messages: str) -> list[dict[str, str]]:
    conversation = [{"role": "system", "content": "system prompt"}]
    conversation.extend({"role": "assistant", "content": message} for message in messages)
    return conversation


def test_clip_tool_content_strips_multimodal_image_payloads() -> None:
    messages = [
        {
            "role": "tool",
            "tool_call_id": "call-1",
            "content": [
                {"type": "text", "text": "图片已读取"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAA"}},
                {"type": "image", "source": {"type": "base64", "data": "BBB"}},
            ],
        }
    ]

    clipped = PlanProgressTracker._clip_tool_content(messages, max_content_len=100)

    assert isinstance(clipped[0]["content"], str)
    assert "图片已读取" in clipped[0]["content"]
    assert "[omitted 2 image part(s)]" in clipped[0]["content"]
    assert "data:image/png;base64" not in clipped[0]["content"]


async def _wait_until(predicate, *, timeout: float = 1.0) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while not predicate():
        if loop.time() >= deadline:
            raise AssertionError("timed out waiting for condition")
        await asyncio.sleep(0.01)


async def _make_started_tracker(
    tmp_path: Path,
    *,
    plan_text: str | None = None,
) -> tuple[PlanProgressTracker, Path, _CollectingHandler, _RecordingHistoryStore]:
    plan_path = tmp_path / "PLAN.yaml"
    plan_path.write_text(
        plan_text
        or "title: demo\nobjective: ship it\nsteps:\n  - id: '1'\n    label: first step\n",
        encoding="utf-8",
    )
    handler = _CollectingHandler()
    history = _RecordingHistoryStore()
    tracker = PlanProgressTracker(
        plan_yaml_path=plan_path,
        profile=None,
        event_handler=handler,  # type: ignore[arg-type]
        session_id="session-1",
        history_store=history,
    )
    tracker.start()
    await asyncio.sleep(0)
    return tracker, plan_path, handler, history


class _RecordingLLM:
    def __init__(self) -> None:
        self.complete_calls: list[dict[str, Any]] = []

    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        config: Any = None,
    ) -> dict[str, Any]:
        self.complete_calls.append(
            {
                "messages": messages,
                "tools": tools,
                "config": config,
            }
        )
        return {
            "tool_calls": [
                {
                    "function": {
                        "arguments": '{"updates":[{"id":"1","status":"running"}]}',
                    }
                }
            ]
        }


@pytest.mark.asyncio
async def test_plan_progress_tracker_persists_plan_status_and_emits_task_updates(
    tmp_path: Path,
) -> None:
    tracker, _, handler, history = await _make_started_tracker(tmp_path)

    async def _fake_call_llm(
        tracker_prompt: str,
        conversation: list[dict[str, object]],
        *,
        loop_name: str = "root",
    ) -> dict[str, object]:
        del tracker_prompt, conversation, loop_name
        return {"updates": [{"id": "1", "status": "running"}]}

    tracker._call_llm = _fake_call_llm  # type: ignore[method-assign]

    try:
        tracker.schedule_update(
            _tracker_conversation("wrote PLAN.yaml"),
            loop_name="root",
            trigger_tool="Write",
        )
        await _wait_until(lambda: len(history.entries) == 1)

        assert history.entries[0]["kind"] == "plan_status"
        assert history.entries[0]["loop_name"] == "root"
        assert history.entries[0]["data"]["statuses"] == {"1": "running"}
        assert history.entries[0]["data"]["trigger_tool"] == "Write"
        assert history.entries[0]["data"]["source_loop"] == "root"
        assert history.entries[0]["data"]["plan_yaml"] == (
            "title: demo\n"
            "objective: ship it\n"
            "steps:\n"
            "- id: '1'\n"
            "  label: first step\n"
            "  status: running\n"
        )
        assert [event.type for event in handler.events] == ["plan:status:update", "task:updated"]
        assert handler.events[1].payload["tasks"] == [
            {
                "id": "1",
                "goal": "first step",
                "skills": [],
                "depends_on": [],
                "status": "in_progress",
                "result_summary": "",
                "number": "1",
            }
        ]
    finally:
        await tracker.finalize(conversation=_tracker_conversation("done"))


@pytest.mark.asyncio
async def test_plan_progress_tracker_injects_trace_headers_per_loop(tmp_path: Path) -> None:
    llm = _RecordingLLM()
    tracker, _, _, _ = await _make_started_tracker(tmp_path)
    tracker._profile = type("Profile", (), {"model": "fast-model"})()
    tracker._llm_factory = lambda profile: llm  # type: ignore[assignment]
    tracker._trace_context = {
        "X-Trace-Session-Id": "session-1",
        "X-Trace-Chat-Run-Id": "chat-1",
        "X-Trace-Loop-Name": "root",
        "X-Trace-Source": "sdk",
    }

    try:
        await tracker._call_llm(
            "prompt",
            _tracker_conversation("wrote PLAN.yaml"),
            loop_name="agent:child-1",
        )
    finally:
        await tracker.finalize(conversation=_tracker_conversation("done"))

    assert llm.complete_calls[0]["config"].model == "fast-model"
    headers = llm.complete_calls[0]["config"].extra_headers
    assert headers["X-Trace-Session-Id"] == "session-1"
    assert headers["X-Trace-Chat-Run-Id"] == "chat-1"
    assert headers["X-Trace-Loop-Name"] == "agent:child-1"
    assert headers["X-Trace-Source"] == "sdk"


def test_validate_plan_yaml_valid_done_when() -> None:
    data = {
        "title": "title",
        "objective": "objective",
        "steps": [
            {
                "label": "leaf",
                "done_when": ["condition 1", "condition 2"],
            }
        ],
    }

    assert validate_plan_yaml(data) == []


def test_validate_plan_yaml_invalid_done_when_type() -> None:
    data = {
        "title": "title",
        "objective": "objective",
        "steps": [{"label": "leaf", "done_when": "condition"}],
    }

    errors = validate_plan_yaml(data)

    assert any("done_when 必须是字符串列表" in error for error in errors)


def test_validate_plan_yaml_invalid_done_when_empty_item() -> None:
    data = {
        "title": "title",
        "objective": "objective",
        "steps": [{"label": "leaf", "done_when": ["condition", "  "]}],
    }

    errors = validate_plan_yaml(data)

    assert any("done_when[2] 不能为空" in error for error in errors)


@pytest.mark.asyncio
async def test_valid_transition_pending_to_running(tmp_path: Path) -> None:
    tracker, _, _, _ = await _make_started_tracker(tmp_path)

    try:
        plan_data = {"steps": [{"id": "1", "label": "step", "status": "pending"}]}

        applied = tracker._apply_updates(plan_data, {"1": "running"})

        assert applied == {"1": "running"}
        assert plan_data["steps"][0]["status"] == "running"
    finally:
        await tracker.finalize(conversation=_tracker_conversation("done"))


@pytest.mark.asyncio
async def test_valid_transition_running_to_done(tmp_path: Path) -> None:
    tracker, _, _, _ = await _make_started_tracker(tmp_path)

    try:
        plan_data = {"steps": [{"id": "1", "label": "step", "status": "running"}]}

        applied = tracker._apply_updates(plan_data, {"1": "done"})

        assert applied == {"1": "done"}
        assert plan_data["steps"][0]["status"] == "done"
    finally:
        await tracker.finalize(conversation=_tracker_conversation("done"))


@pytest.mark.asyncio
async def test_invalid_transition_done_to_pending(tmp_path: Path) -> None:
    tracker, _, _, _ = await _make_started_tracker(tmp_path)

    try:
        plan_data = {"steps": [{"id": "1", "label": "step", "status": "done"}]}

        applied = tracker._apply_updates(plan_data, {"1": "pending"})

        assert applied == {}
        assert plan_data["steps"][0]["status"] == "done"
    finally:
        await tracker.finalize(conversation=_tracker_conversation("done"))


@pytest.mark.asyncio
async def test_valid_transition_done_to_running(tmp_path: Path) -> None:
    tracker, _, _, _ = await _make_started_tracker(tmp_path)

    try:
        plan_data = {"steps": [{"id": "1", "label": "step", "status": "done"}]}

        applied = tracker._apply_updates(plan_data, {"1": "running"})

        assert applied == {"1": "running"}
        assert plan_data["steps"][0]["status"] == "running"
    finally:
        await tracker.finalize(conversation=_tracker_conversation("done"))


@pytest.mark.asyncio
async def test_valid_transition_failed_to_running(tmp_path: Path) -> None:
    tracker, _, _, _ = await _make_started_tracker(tmp_path)

    try:
        plan_data = {"steps": [{"id": "1", "label": "step", "status": "failed"}]}

        applied = tracker._apply_updates(plan_data, {"1": "running"})

        assert applied == {"1": "running"}
        assert plan_data["steps"][0]["status"] == "running"
    finally:
        await tracker.finalize(conversation=_tracker_conversation("done"))


@pytest.mark.asyncio
async def test_propagate_parent_done_all_children_done(tmp_path: Path) -> None:
    tracker, _, _, _ = await _make_started_tracker(tmp_path)

    try:
        plan_data = {
            "steps": [
                {
                    "id": "1",
                    "label": "parent",
                    "status": "running",
                    "children": [
                        {"id": "1.1", "label": "child 1", "status": "done"},
                        {"id": "1.2", "label": "child 2", "status": "running"},
                    ],
                }
            ]
        }

        applied = tracker._apply_updates(plan_data, {"1.2": "done"})

        assert applied == {"1.2": "done", "1": "done"}
        assert plan_data["steps"][0]["status"] == "done"
    finally:
        await tracker.finalize(conversation=_tracker_conversation("done"))


@pytest.mark.asyncio
async def test_propagate_parent_done_skips_parent_with_done_when(tmp_path: Path) -> None:
    tracker, _, _, _ = await _make_started_tracker(tmp_path)

    try:
        plan_data = {
            "steps": [
                {
                    "id": "1",
                    "label": "parent",
                    "status": "running",
                    "done_when": ["manual verification"],
                    "children": [
                        {"id": "1.1", "label": "child 1", "status": "done"},
                        {"id": "1.2", "label": "child 2", "status": "running"},
                    ],
                }
            ]
        }

        applied = tracker._apply_updates(plan_data, {"1.2": "done"})

        assert applied == {"1.2": "done"}
        assert plan_data["steps"][0]["status"] == "running"
    finally:
        await tracker.finalize(conversation=_tracker_conversation("done"))


@pytest.mark.asyncio
async def test_burst_merge_same_loop(tmp_path: Path) -> None:
    tracker, _, _, _ = await _make_started_tracker(tmp_path)
    processed: list[tuple[str, str, list[dict[str, object]]]] = []
    processed_event = asyncio.Event()

    async def _fake_process(request) -> None:
        processed.append((request.loop_name, request.trigger_tool, request.conversation))
        processed_event.set()

    tracker._process = _fake_process  # type: ignore[method-assign]

    try:
        tracker.schedule_update(_tracker_conversation("first"), loop_name="root", trigger_tool="Write")
        tracker.schedule_update(_tracker_conversation("second"), loop_name="root", trigger_tool="Edit")
        tracker.schedule_update(_tracker_conversation("third"), loop_name="root", trigger_tool="RunSkillTool")

        await asyncio.wait_for(processed_event.wait(), timeout=1)

        assert processed == [
            ("root", "RunSkillTool", _tracker_conversation("third")),
        ]
    finally:
        await tracker.finalize(conversation=_tracker_conversation("done"))


@pytest.mark.asyncio
async def test_burst_no_merge_different_loop(tmp_path: Path) -> None:
    tracker, _, _, _ = await _make_started_tracker(tmp_path)
    processed: list[tuple[str, str]] = []

    async def _fake_process(request) -> None:
        processed.append((request.loop_name, request.trigger_tool))

    tracker._process = _fake_process  # type: ignore[method-assign]

    try:
        tracker.schedule_update(_tracker_conversation("root update"), loop_name="root", trigger_tool="Write")
        tracker.schedule_update(
            _tracker_conversation("worker update"),
            loop_name="worker-1",
            trigger_tool="RunSkillTool",
        )

        await _wait_until(lambda: len(processed) == 2)

        assert processed == [("root", "Write"), ("worker-1", "RunSkillTool")]
    finally:
        await tracker.finalize(conversation=_tracker_conversation("done"))


@pytest.mark.asyncio
async def test_finalize_receives_conversation(tmp_path: Path) -> None:
    tracker, _, _, _ = await _make_started_tracker(tmp_path)
    llm_calls: list[list[dict[str, object]]] = []

    async def _fake_call_llm(
        tracker_prompt: str,
        conversation: list[dict[str, object]],
        *,
        loop_name: str = "root",
    ) -> dict[str, object]:
        del tracker_prompt, loop_name
        llm_calls.append(conversation)
        return {}

    tracker._call_llm = _fake_call_llm  # type: ignore[method-assign]

    queued_conversation = _tracker_conversation("queued update")
    final_conversation = _tracker_conversation("final conversation")

    tracker.schedule_update(queued_conversation, loop_name="root", trigger_tool="Write")
    await _wait_until(lambda: len(llm_calls) == 1)
    await tracker.finalize(conversation=final_conversation, final_output="真正的最终输出")

    assert llm_calls[0] == queued_conversation
    final_call = llm_calls[1]
    # final_pass appends a review prompt after the conversation
    assert final_call[:-1] == final_conversation
    final_msg = final_call[-1]
    assert final_msg["role"] == "user"
    assert "智能体已完成本轮对话" in final_msg["content"]
    assert "真正的最终输出" in final_msg["content"]


@pytest.mark.asyncio
async def test_process_reloads_latest_plan_before_writing(tmp_path: Path) -> None:
    original_plan = (
        "title: demo\n"
        "objective: ship it\n"
        "steps:\n"
        "  - id: '1'\n"
        "    label: first step\n"
    )
    tracker, plan_path, _, history = await _make_started_tracker(
        tmp_path,
        plan_text=original_plan,
    )
    llm_started = asyncio.Event()
    allow_llm_finish = asyncio.Event()

    async def _fake_call_llm(
        tracker_prompt: str,
        conversation: list[dict[str, object]],
        *,
        loop_name: str = "root",
    ) -> dict[str, object]:
        del tracker_prompt, conversation, loop_name
        llm_started.set()
        await allow_llm_finish.wait()
        return {"updates": [{"id": "1", "status": "running"}]}

    tracker._call_llm = _fake_call_llm  # type: ignore[method-assign]

    try:
        tracker.schedule_update(
            _tracker_conversation("wrote source file"),
            loop_name="root",
            trigger_tool="Write",
        )
        await asyncio.wait_for(llm_started.wait(), timeout=1)

        plan_path.write_text(
            original_plan + "notes:\n  - keep me\n",
            encoding="utf-8",
        )

        allow_llm_finish.set()
        await _wait_until(lambda: len(history.entries) == 1)

        updated_plan = plan_path.read_text(encoding="utf-8")
        assert "status: running" in updated_plan
        assert "notes:\n- keep me\n" in updated_plan
    finally:
        allow_llm_finish.set()
        await tracker.finalize(conversation=_tracker_conversation("done"))
