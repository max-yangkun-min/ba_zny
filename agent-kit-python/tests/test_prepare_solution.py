"""Solution 文本文件准备流程。"""

import pytest

from blade_agent_kit.client import BladeAgentClient


@pytest.mark.asyncio
async def test_prepare_solution_posts_sorted_text_files(tmp_path, monkeypatch) -> None:
    (tmp_path / "roles" / "writer").mkdir(parents=True)
    (tmp_path / "solution.yaml").write_text("id: resume\n", encoding="utf-8")
    (tmp_path / "roles" / "writer" / "role.yaml").write_text(
        "id: writer\n", encoding="utf-8"
    )
    captured: dict[str, object] = {}

    async def fake_post_json(path: str, *, json: dict) -> dict:
        captured.update(path=path, json=json)
        return {
            "asset_id": "asset-1",
            "solution_id": "resume",
            "roles": ["writer"],
            "expires_at": "2026-07-23T00:00:00Z",
        }

    client = BladeAgentClient("http://test", token="sk-blade-test")
    monkeypatch.setattr(client._rest, "post_json", fake_post_json)

    prepared = await client.prepare_solution(tmp_path)

    assert captured == {
        "path": "/api/session-assets/solutions",
        "json": {
            "files": [
                {"path": "roles/writer/role.yaml", "content": "id: writer\n"},
                {"path": "solution.yaml", "content": "id: resume\n"},
            ]
        },
    }
    assert prepared.asset_id == "asset-1"
    assert prepared.solution_id == "resume"
    assert prepared.roles == ["writer"]


@pytest.mark.asyncio
async def test_prepare_solution_rejects_non_utf8_file(tmp_path) -> None:
    (tmp_path / "solution.yaml").write_bytes(b"\xff")
    client = BladeAgentClient("http://test", token="sk-blade-test")

    with pytest.raises(UnicodeDecodeError):
        await client.prepare_solution(tmp_path)
