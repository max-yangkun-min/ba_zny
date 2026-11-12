from copy import deepcopy

import pytest

from blade_agent.host.sessions.context import ContextBuilder


@pytest.mark.parametrize("role", ["user", "tool"])
@pytest.mark.parametrize("image_count", [1, 2], ids=["single", "multiple"])
def test_timestamp_projection_keeps_image_positions(role, image_count):
    content = []
    for index in range(image_count):
        content.extend([
            {"type": "text", "text": f"image {index}"},
            {"type": "image_url", "image_url": {"url": f"https://example.test/{index}.png"}},
        ])
    entry = {
        "id": "image-entry",
        "kind": "message",
        "timestamp": "2026-11-12T16:02:00Z",
        "received_at": "2026-11-12T23:59:58+08:00",
        "time_zone": "Asia/Shanghai",
        "message": {
            "role": role,
            "content": content,
            "_image_part_indices": list(range(1, image_count * 2, 2)),
            **({"tool_call_id": "read-image"} if role == "tool" else {}),
        },
    }
    original = deepcopy(entry)

    [projected] = ContextBuilder._entries_to_messages([entry])

    assert projected["content"][0] == {
        "type": "text", "text": "[2026-11-12T23:59:58+08:00]",
    }
    assert projected["content"][1:] == content
    assert projected["_image_part_indices"] == list(range(2, image_count * 2 + 1, 2))
    assert entry == original

    [reprojected] = ContextBuilder._entries_to_messages([{**entry, "message": projected}])
    assert reprojected == projected
    assert entry == original
