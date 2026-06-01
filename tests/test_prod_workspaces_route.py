from __future__ import annotations

from types import SimpleNamespace

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import prod_workspaces


class _FakePlatformService:
    def __init__(self) -> None:
        self.validated_users: list[str] = []
        self.command_tokens: list[str] = []

    def ensure_user_token_with_validation(
        self,
        *,
        user_id: str,
        email: str | None,
        name: str,
        validate_interval_seconds: int,
    ):
        del email, name, validate_interval_seconds
        self.validated_users.append(user_id)
        return SimpleNamespace(token=f"token-{user_id}"), False

    def run_command_json(self, args: list[str], *, user_token: str):
        assert args == ["workspace", "get", "workspace-1", "--output", "json"]
        self.command_tokens.append(user_token)
        return {"id": "workspace-1"}


class _FakeWorkspaceCreateService:
    def __init__(self) -> None:
        self.validated: list[dict[str, str | None]] = []
        self.commands: list[tuple[list[str], str]] = []

    def ensure_user_token_with_validation(
        self,
        *,
        user_id: str | None = None,
        email: str | None = None,
        name: str | None = None,
        validate_interval_seconds: int,
    ):
        del validate_interval_seconds
        if user_id:
            record_user_id = f"multica-{user_id}"
            token = f"token-{user_id}"
        else:
            record_user_id = f"multica-{email}"
            token = f"token-{email}"
        self.validated.append({"user_id": user_id, "email": email, "name": name})
        return SimpleNamespace(user_id=record_user_id, token=token), False

    def run_command_json(self, args: list[str], *, user_token: str):
        self.commands.append((args, user_token))
        if args == ["workspace", "list", "--output", "json"]:
            return []
        if args[:2] == ["workspace", "create"]:
            return {"id": "workspace-1", "slug": "team-work"}
        raise AssertionError(f"unexpected args: {args}")


class _FakeWorkspaceAgentService:
    def __init__(self) -> None:
        self.commands: list[tuple[list[str], str]] = []

    def run_command_json(self, args: list[str], *, user_token: str):
        self.commands.append((args, user_token))
        return [{"id": "agent-1", "name": "Agent 1"}]


def _auth(user_id: str) -> AuthenticatedUser:
    return AuthenticatedUser(
        user_id=user_id,
        username=user_id,
        avatar_url=None,
        claims={"email": f"{user_id}@example.test"},
    )


def test_workspace_token_cache_is_scoped_by_user(monkeypatch) -> None:
    service = _FakePlatformService()
    prod_workspaces._WORKSPACE_USER_TOKEN_CACHE.clear()
    monkeypatch.setattr(prod_workspaces, "get_agent_platform_service", lambda: service)

    first = prod_workspaces._resolve_user_token_for_workspace("workspace-1", auth=_auth("user-a"))
    second = prod_workspaces._resolve_user_token_for_workspace("workspace-1", auth=_auth("user-b"))
    first_again = prod_workspaces._resolve_user_token_for_workspace("workspace-1", auth=_auth("user-a"))

    assert first == "token-user-a"
    assert second == "token-user-b"
    assert first_again == "token-user-a"
    assert service.validated_users == ["user-a", "user-b"]
    assert service.command_tokens == ["token-user-a", "token-user-b"]


def test_create_workspace_uses_system_token_and_adds_selected_members(monkeypatch) -> None:
    service = _FakeWorkspaceCreateService()
    system_api_calls: list[dict[str, object]] = []

    def fake_system_api_json(**kwargs):
        system_api_calls.append(kwargs)
        if kwargs.get("path") == "/api/workspaces":
            return {"id": "workspace-1", "slug": "team-work"}
        return {"ok": True}

    monkeypatch.setenv("MULTICA_SYSTEM_TOKEN", "system-token")
    monkeypatch.setattr(prod_workspaces, "get_agent_platform_service", lambda: service)
    monkeypatch.setattr(
        "blade_agent.server.routes.prod_users._read_mock_users",
        lambda: [
            {
                "sub": "system",
                "email": "system@bladeai.com",
                "name": "system",
                "preferred_username": "system",
            },
            {
                "sub": "user-a",
                "email": "user-a@example.test",
                "name": "user-a",
                "preferred_username": "user-a",
            },
            {
                "sub": "user-b",
                "email": "user-b@example.test",
                "name": "User B",
                "preferred_username": "user-b",
            },
            {
                "sub": "user-c",
                "email": "user-c@example.test",
                "name": "User C",
                "preferred_username": "user-c",
            },
        ],
    )
    monkeypatch.setattr(
        prod_workspaces,
        "_multica_system_api_json",
        fake_system_api_json,
    )

    created = prod_workspaces.create_user_workspace(
        prod_workspaces.WorkspaceCreateRequest(
            name="Team Work",
            description="Shared work",
            member_user_ids=["system", "user-a", "user-b", "user-c", "user-b"],
        ),
        auth=_auth("user-a"),
    )

    assert created["id"] == "workspace-1"
    assert service.commands == [
        (["workspace", "list", "--output", "json"], "system-token"),
    ]
    assert service.validated == [
        {"user_id": "user-a", "email": "user-a@example.test", "name": "user-a"},
        {"user_id": None, "email": "user-b@example.test", "name": "User B"},
        {"user_id": None, "email": "user-c@example.test", "name": "User C"},
    ]
    assert system_api_calls == [
        {
            "method": "POST",
            "path": "/api/workspaces",
            "json_body": {
                "name": "Team Work",
                "slug": "team-work",
                "description": "Shared work",
                "starter_issue": False,
            },
        },
        {
            "method": "POST",
            "path": "/api/system/workspaces/workspace-1/members",
            "json_body": {"user_id": "multica-user-a", "role": "owner"},
        },
        {
            "method": "POST",
            "path": "/api/system/workspaces/workspace-1/members",
            "json_body": {"user_id": "multica-user-b@example.test", "role": "member"},
        },
        {
            "method": "POST",
            "path": "/api/system/workspaces/workspace-1/members",
            "json_body": {"user_id": "multica-user-c@example.test", "role": "member"},
        },
    ]


def test_list_workspace_agents_passes_workspace_id(monkeypatch) -> None:
    service = _FakeWorkspaceAgentService()
    monkeypatch.setattr(prod_workspaces, "get_agent_platform_service", lambda: service)
    monkeypatch.setattr(
        prod_workspaces,
        "_resolve_user_token_for_workspace",
        lambda workspace_id, *, auth: "user-token",
    )

    payload = prod_workspaces.list_workspace_agents("workspace-1", auth=_auth("user-a"))

    assert payload == {"items": [{"id": "agent-1", "name": "Agent 1"}]}
    assert service.commands == [
        (
            ["agent", "list", "--workspace-id", "workspace-1", "--output", "json"],
            "user-token",
        )
    ]
