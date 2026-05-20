"""list_sessions pagination parsing."""

from blade_agent_kit.client import BladeAgentClient


def test_list_sessions_extracts_items(monkeypatch) -> None:
    class FakeResponse:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict:
            return {
                "items": [{"id": "s1", "intent": "a"}],
                "total": 1,
                "limit": 20,
                "offset": 0,
            }

    class FakeClient:
        def get(self, path: str, params: dict | None = None) -> FakeResponse:
            assert path == "/api/sessions"
            assert params == {"limit": 100, "offset": 0}
            return FakeResponse()

        def __enter__(self):
            return self

        def __exit__(self, *args: object) -> None:
            return None

    client = BladeAgentClient("http://test")
    monkeypatch.setattr(client, "_client", lambda: FakeClient())

    sessions = client.list_sessions()
    assert sessions == [{"id": "s1", "intent": "a"}]
