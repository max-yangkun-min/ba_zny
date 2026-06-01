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
