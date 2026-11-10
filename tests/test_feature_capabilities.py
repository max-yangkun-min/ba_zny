"""Authorization snapshots must bind verified OAuth subjects and expire fail closed."""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import httpx

from blade_agent.server import capabilities


def test_snapshot_is_user_scoped_and_failure_does_not_extend_allow(monkeypatch):
    capabilities._cache.clear()
    monkeypatch.setattr(
        capabilities.deps,
        "get_auth",
        lambda: SimpleNamespace(
            config=SimpleNamespace(
                oauth=SimpleNamespace(
                    internal_endpoint="https://oauth.example", service_key="service-key"
                )
            )
        ),
    )
    monkeypatch.setattr(
        capabilities.deps,
        "get_user_db",
        lambda: SimpleNamespace(
            get_casdoor_subject_for_user=lambda user: {
                "a": "subject-a",
                "b": "subject-b",
            }.get(user)
        ),
    )
    seen = []

    def get(url, **kwargs):
        seen.append((url, kwargs["headers"]))
        subject = url.rsplit("/", 1)[-1]
        return httpx.Response(
            200,
            json={
                "user_id": subject,
                "capabilities": ["browser.use"] if subject == "subject-a" else [],
                "expires_at": (
                    datetime.now(timezone.utc) + timedelta(seconds=20)
                ).isoformat(),
            },
            request=httpx.Request("GET", url),
        )

    monkeypatch.setattr(capabilities.httpx, "get", get)
    assert capabilities.user_capabilities("a")["capabilities"] == ["browser.use"]
    assert capabilities.user_capabilities("b")["capabilities"] == []
    assert capabilities.user_capabilities("unbound")["status"] == "unknown"
    assert len(seen) == 2
    assert seen[0][0].endswith("/subject-a")
    assert seen[0][1] == {"Authorization": "Bearer service-key"}
    for value in capabilities._cache.values():
        value["expires_at"] = "2000-01-01T00:00:00Z"
    monkeypatch.setattr(
        capabilities.httpx,
        "get",
        lambda *a, **k: (_ for _ in ()).throw(httpx.ConnectError("offline")),
    )
    failed = capabilities.user_capabilities("a")
    assert failed["status"] == "unknown"
    assert failed["capabilities"] == []
    capabilities._cache.clear()
