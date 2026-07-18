from __future__ import annotations

from blade_agent.server.routes._project_import_export import (
    _filter_importable_task_events,
)


def test_import_drops_events_backed_by_unavailable_local_git_objects() -> None:
    events = [
        {"task_id": 7, "kind": "change_revision", "payload_json": "{}"},
        {"task_id": 7, "kind": "merge_requested", "payload_json": "{}"},
        {"task_id": 7, "kind": "review_comment", "description": "保留评论"},
        {"task_id": 8, "kind": "change_closed", "payload_json": "{}"},
    ]

    retained, affected_tasks, dropped = _filter_importable_task_events(events)

    assert retained == [events[2]]
    assert affected_tasks == {7, 8}
    assert dropped == 3
