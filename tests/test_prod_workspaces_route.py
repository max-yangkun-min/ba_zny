from __future__ import annotations

from types import SimpleNamespace

from fastapi import BackgroundTasks
from fastapi import HTTPException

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
        if args == ["runtime", "list", "--workspace-id", "workspace-1", "--output", "json"]:
            return [{"id": "rt-bladeai", "provider": "bladeai"}]
        if args == ["runtime", "list", "--workspace-id", "workspace-general", "--output", "json"]:
            return [{"id": "rt-bladeai", "provider": "bladeai"}]
        if args == [
            "agent",
            "list",
            "--workspace-id",
            "workspace-1",
            "--include-archived",
            "--output",
            "json",
        ]:
            return []
        if args == [
            "agent",
            "list",
            "--workspace-id",
            "workspace-general",
            "--include-archived",
            "--output",
            "json",
        ]:
            return []
        if args[:2] == ["agent", "create"]:
            return {"id": "workspace-agent-1", "name": args[args.index("--name") + 1]}
        if args == ["agent", "list", "--workspace-id", "workspace-1", "--output", "json"]:
            return [
                {
                    "id": "workspace-agent-1",
                    "name": "Workspace Agent",
                    "custom_env": {
                        "BLADEAI_SOLUTION_ID": "solution-1",
                        "BLADEAI_BIZ_ROLE_ID": "role-1",
                    },
                }
            ]
        if args == ["agent", "list", "--workspace-id", "workspace-general", "--output", "json"]:
            return [{"id": "workspace-general-agent", "name": "bladeai", "custom_env": {}}]
        raise AssertionError(f"unexpected args: {args}")

    def run_command(self, args: list[str], *, user_token: str):
        self.commands.append((args, user_token))
        return ""


class _FakeWorkspaceAgentService:
    def __init__(self) -> None:
        self.commands: list[tuple[list[str], str]] = []

    def run_command_json(self, args: list[str], *, user_token: str):
        self.commands.append((args, user_token))
        return [{"id": "agent-1", "name": "Agent 1"}]


class _FakeWorkspaceListService:
    def __init__(self) -> None:
        self.commands: list[tuple[list[str], str]] = []

    def ensure_user_token_with_validation(
        self,
        *,
        user_id: str,
        email: str | None,
        name: str,
        validate_interval_seconds: int,
    ):
        del email, name, validate_interval_seconds
        return SimpleNamespace(user_id=f"multica-{user_id}", token=f"token-{user_id}"), False

    def run_command_json(self, args: list[str], *, user_token: str):
        self.commands.append((args, user_token))
        if args == ["workspace", "list", "--output", "json"]:
            return {"items": [{"id": "workspace-1", "name": "Workspace 1"}]}
        if args == ["workspace", "member", "list", "workspace-1", "--output", "json"]:
            return {"items": [{"user_id": "multica-user-a", "role": "owner"}]}
        raise AssertionError(f"unexpected args: {args}")


class _FakeAgentBizRoleStore:
    def get(self, record_id: str, *, user_id: str):
        return SimpleNamespace(
            id=record_id,
            user_id=user_id,
            name="Workspace Agent",
            solution_id="solution-1",
            biz_role_id="role-1",
            runtime_provider="bladeai",
            instructions="",
        )


def _auth(user_id: str) -> AuthenticatedUser:
    return AuthenticatedUser(
        user_id=user_id,
        username=user_id,
        avatar_url=None,
        claims={"email": f"{user_id}@example.test"},
    )


def _run_background_tasks(background_tasks: BackgroundTasks) -> None:
    for task in background_tasks.tasks:
        task.func(*task.args, **task.kwargs)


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


def test_list_user_workspaces_adds_current_member_role(monkeypatch) -> None:
    service = _FakeWorkspaceListService()
    monkeypatch.setattr(prod_workspaces, "get_agent_platform_service", lambda: service)

    payload = prod_workspaces.list_user_workspaces(auth=_auth("user-a"))

    assert payload == {
        "items": [{"id": "workspace-1", "name": "Workspace 1", "role": "owner"}],
    }
    assert service.commands == [
        (["workspace", "list", "--output", "json"], "token-user-a"),
        (["workspace", "member", "list", "workspace-1", "--output", "json"], "token-user-a"),
    ]


def test_create_workspace_uses_system_token_and_adds_selected_members(monkeypatch) -> None:
    service = _FakeWorkspaceCreateService()
    system_api_calls: list[dict[str, object]] = []

    def fake_system_api_json(**kwargs):
        system_api_calls.append(kwargs)
        if kwargs.get("path") == "/api/workspaces":
            return {"id": "workspace-1", "slug": "team-work"}
        return {"ok": True}

    def fake_multica_api_json(**kwargs):
        assert kwargs == {
            "user_token": "system-token",
            "method": "GET",
            "path": "/api/runtimes",
            "params": {"workspace_id": "workspace-1"},
        }
        return [{"id": "rt-bladeai", "provider": "bladeai"}]

    monkeypatch.setenv("MULTICA_SYSTEM_TOKEN", "system-token")
    monkeypatch.setattr(prod_workspaces, "get_agent_platform_service", lambda: service)
    monkeypatch.setattr(prod_workspaces, "get_agent_biz_role_store", lambda: _FakeAgentBizRoleStore())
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
    monkeypatch.setattr(prod_workspaces, "_multica_api_json", fake_multica_api_json)
    background_tasks = BackgroundTasks()
    created = prod_workspaces.create_user_workspace(
        prod_workspaces.WorkspaceCreateRequest(
            name="Team Work",
            description="Shared work",
            member_user_ids=["system", "user-a", "user-b", "user-c", "user-b"],
            agent_ids=["record-1", "record-1"],
        ),
        background_tasks=background_tasks,
        auth=_auth("user-a"),
    )

    assert created["id"] == "workspace-1"
    assert created["post_create_setup_status"] == "running"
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
        }
    ]
    assert service.commands == [
        (["workspace", "list", "--output", "json"], "system-token"),
    ]

    _run_background_tasks(background_tasks)

    assert service.commands == [
        (["workspace", "list", "--output", "json"], "system-token"),
        (
            [
                "agent",
                "list",
                "--workspace-id",
                "workspace-1",
                "--include-archived",
                "--output",
                "json",
            ],
            "system-token",
        ),
        (
            [
                "agent",
                "create",
                "--workspace-id",
                "workspace-1",
                "--name",
                "Workspace Agent",
                "--runtime-id",
                "rt-bladeai",
                "--visibility",
                "workspace",
                "--max-concurrent-tasks",
                "50",
                "--custom-env",
                '{"BLADEAI_BIZ_ROLE_ID": "role-1", "BLADEAI_SOLUTION_ID": "solution-1"}',
                "--output",
                "json",
            ],
            "system-token",
        ),
        (
            ["agent", "list", "--workspace-id", "workspace-1", "--output", "json"],
            "system-token",
        ),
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


def test_create_workspace_fetches_runtimes_once_for_selected_agents(monkeypatch) -> None:
    service = _FakeWorkspaceCreateService()

    def fake_system_api_json(**kwargs):
        if kwargs.get("path") == "/api/workspaces":
            return {"id": "workspace-1", "slug": "team-work"}
        return {"ok": True}

    runtime_api_calls: list[dict[str, object]] = []

    def fake_multica_api_json(**kwargs):
        runtime_api_calls.append(kwargs)
        return [{"id": "rt-bladeai", "provider": "bladeai"}]

    monkeypatch.setenv("MULTICA_SYSTEM_TOKEN", "system-token")
    monkeypatch.setattr(prod_workspaces, "get_agent_platform_service", lambda: service)
    monkeypatch.setattr(prod_workspaces, "get_agent_biz_role_store", lambda: _FakeAgentBizRoleStore())
    monkeypatch.setattr(prod_workspaces, "_multica_system_api_json", fake_system_api_json)
    monkeypatch.setattr(prod_workspaces, "_multica_api_json", fake_multica_api_json)

    background_tasks = BackgroundTasks()
    created = prod_workspaces.create_user_workspace(
        prod_workspaces.WorkspaceCreateRequest(
            name="Team Work",
            agent_ids=["record-1", "record-2"],
        ),
        background_tasks=background_tasks,
        auth=_auth("user-a"),
    )

    assert created["id"] == "workspace-1"
    assert runtime_api_calls == []
    _run_background_tasks(background_tasks)
    assert runtime_api_calls == [
        {
            "user_token": "system-token",
            "method": "GET",
            "path": "/api/runtimes",
            "params": {"workspace_id": "workspace-1"},
        }
    ]


def test_workspace_runtimes_retries_empty_runtime_list(monkeypatch) -> None:
    calls: list[dict[str, object]] = []

    def fake_multica_api_json(**kwargs):
        calls.append(kwargs)
        if len(calls) == 1:
            return []
        return [{"id": "rt-bladeai", "provider": "bladeai"}]

    monkeypatch.setenv("MULTICA_SYSTEM_TOKEN", "system-token")
    monkeypatch.setattr(prod_workspaces, "_multica_api_json", fake_multica_api_json)
    monkeypatch.setattr(prod_workspaces.time, "sleep", lambda seconds: None)

    runtimes = prod_workspaces._workspace_runtimes(
        workspace_id="workspace-1",
    )

    assert runtimes == [{"id": "rt-bladeai", "provider": "bladeai"}]
    assert calls == [
        {
            "user_token": "system-token",
            "method": "GET",
            "path": "/api/runtimes",
            "params": {"workspace_id": "workspace-1"},
        },
        {
            "user_token": "system-token",
            "method": "GET",
            "path": "/api/runtimes",
            "params": {"workspace_id": "workspace-1"},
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
    monkeypatch.setenv("MULTICA_SYSTEM_TOKEN", "system-token")
    monkeypatch.setattr(
        prod_workspaces,
        "_multica_api_json",
        lambda **kwargs: [{"id": "rt-bladeai", "provider": "bladeai"}],
    )

    payload = prod_workspaces.list_workspace_agents("workspace-1", auth=_auth("user-a"))

    assert payload == {"items": [{"id": "agent-1", "name": "Agent 1"}]}
    assert service.commands == [
        (
            ["agent", "list", "--workspace-id", "workspace-1", "--output", "json"],
            "user-token",
        )
    ]


def test_update_workspace_uses_workspace_update_command(monkeypatch) -> None:
    service = _FakeWorkspaceCreateService()
    monkeypatch.setattr(prod_workspaces, "get_agent_platform_service", lambda: service)
    monkeypatch.setattr(
        prod_workspaces,
        "_resolve_user_token_for_workspace",
        lambda workspace_id, *, auth: "user-token",
    )

    def fake_run_command_json(args: list[str], *, user_token: str):
        service.commands.append((args, user_token))
        return {"id": "workspace-1", "name": "New Name", "description": "New Description"}

    service.run_command_json = fake_run_command_json  # type: ignore[method-assign]

    payload = prod_workspaces.update_user_workspace(
        "workspace-1",
        prod_workspaces.WorkspaceUpdateRequest(name="New Name", description="New Description"),
        auth=_auth("user-a"),
    )

    assert payload["name"] == "New Name"
    assert service.commands == [
        (
            [
                "workspace",
                "update",
                "workspace-1",
                "--output",
                "json",
                "--name",
                "New Name",
                "--description",
                "New Description",
            ],
            "user-token",
        )
    ]


def test_create_workspace_does_not_wait_when_agent_connection_fails(monkeypatch) -> None:
    service = _FakeWorkspaceCreateService()
    system_api_calls: list[dict[str, object]] = []

    def fake_system_api_json(**kwargs):
        system_api_calls.append(kwargs)
        if kwargs.get("path") == "/api/workspaces":
            return {"id": "workspace-1", "slug": "team-work"}
        return {"ok": True}

    monkeypatch.setenv("MULTICA_SYSTEM_TOKEN", "system-token")
    monkeypatch.setattr(prod_workspaces, "get_agent_platform_service", lambda: service)
    monkeypatch.setattr(prod_workspaces, "_multica_system_api_json", fake_system_api_json)
    monkeypatch.setattr(
        prod_workspaces,
        "_add_workspace_agent_with_token",
        lambda **kwargs: (_ for _ in ()).throw(HTTPException(422, "runtime unavailable")),
    )
    monkeypatch.setattr(prod_workspaces, "_workspace_runtimes", lambda **kwargs: [])

    background_tasks = BackgroundTasks()
    created = prod_workspaces.create_user_workspace(
        prod_workspaces.WorkspaceCreateRequest(
            name="Team Work",
            agent_ids=["record-1"],
        ),
        background_tasks=background_tasks,
        auth=_auth("user-a"),
    )

    assert created["id"] == "workspace-1"
    assert "agent_connection_warning" not in created
    _run_background_tasks(background_tasks)


def test_add_workspace_member_uses_system_member_api(monkeypatch) -> None:
    service = _FakeWorkspaceCreateService()
    system_api_calls: list[dict[str, object]] = []
    monkeypatch.setattr(prod_workspaces, "get_agent_platform_service", lambda: service)
    monkeypatch.setattr(
        prod_workspaces,
        "_resolve_user_token_for_workspace",
        lambda workspace_id, *, auth: "user-token",
    )
    monkeypatch.setattr(
        "blade_agent.server.routes.prod_users._read_mock_users",
        lambda: [
            {
                "sub": "user-b",
                "email": "user-b@example.test",
                "name": "User B",
                "preferred_username": "user-b",
            },
        ],
    )
    monkeypatch.setattr(
        prod_workspaces,
        "_multica_system_api_json",
        lambda **kwargs: system_api_calls.append(kwargs) or {"ok": True},
    )

    payload = prod_workspaces.add_workspace_member(
        "workspace-1",
        prod_workspaces.WorkspaceMemberAddRequest(user_id="user-b"),
        auth=_auth("user-a"),
    )

    assert payload == {"ok": True}
    assert service.validated == [
        {"user_id": None, "email": "user-b@example.test", "name": "User B"},
    ]
    assert system_api_calls == [
        {
            "method": "POST",
            "path": "/api/system/workspaces/workspace-1/members",
            "json_body": {"user_id": "multica-user-b@example.test", "role": "member"},
        },
    ]


def test_connect_workspace_agent_uses_agent_add_with_workspace_id(monkeypatch) -> None:
    service = _FakeWorkspaceCreateService()
    monkeypatch.setattr(prod_workspaces, "get_agent_platform_service", lambda: service)
    monkeypatch.setattr(prod_workspaces, "get_agent_biz_role_store", lambda: _FakeAgentBizRoleStore())
    monkeypatch.setattr(
        prod_workspaces,
        "_resolve_user_token_for_workspace",
        lambda workspace_id, *, auth: "user-token",
    )
    monkeypatch.setenv("MULTICA_SYSTEM_TOKEN", "system-token")
    monkeypatch.setattr(
        prod_workspaces,
        "_multica_api_json",
        lambda **kwargs: [{"id": "rt-bladeai", "provider": "bladeai"}],
    )

    payload = prod_workspaces.connect_workspace_agent(
        "workspace-1",
        prod_workspaces.WorkspaceAgentConnectRequest(agent_id="record-1"),
        auth=_auth("user-a"),
    )

    assert payload["ok"] is True
    assert payload["agent_id"] == "workspace-agent-1"
    assert payload["workspace_id"] == "workspace-1"
    assert service.commands == [
        (
            [
                "agent",
                "list",
                "--workspace-id",
                "workspace-1",
                "--include-archived",
                "--output",
                "json",
            ],
            "system-token",
        ),
        (
            [
                "agent",
                "create",
                "--workspace-id",
                "workspace-1",
                "--name",
                "Workspace Agent",
                "--runtime-id",
                "rt-bladeai",
                "--visibility",
                "workspace",
                "--max-concurrent-tasks",
                "50",
                "--custom-env",
                '{"BLADEAI_BIZ_ROLE_ID": "role-1", "BLADEAI_SOLUTION_ID": "solution-1"}',
                "--output",
                "json",
            ],
            "system-token",
        ),
        (
            ["agent", "list", "--workspace-id", "workspace-1", "--output", "json"],
            "system-token",
        ),
    ]


def test_connect_general_bladeai_agent_creates_without_solution_env(monkeypatch) -> None:
    service = _FakeWorkspaceCreateService()
    monkeypatch.setattr(prod_workspaces, "get_agent_platform_service", lambda: service)
    monkeypatch.setattr(
        prod_workspaces,
        "_resolve_user_token_for_workspace",
        lambda workspace_id, *, auth: "user-token",
    )
    monkeypatch.setenv("MULTICA_SYSTEM_TOKEN", "system-token")
    monkeypatch.setattr(
        prod_workspaces,
        "_multica_api_json",
        lambda **kwargs: [{"id": "rt-bladeai", "provider": "bladeai"}],
    )

    payload = prod_workspaces.connect_workspace_agent(
        "workspace-general",
        prod_workspaces.WorkspaceAgentConnectRequest(agent_id="bladeai-general-assistant"),
        auth=_auth("user-a"),
    )

    assert payload["ok"] is True
    assert payload["agent_id"] == "workspace-general-agent"
    assert payload["workspace_id"] == "workspace-general"
    assert service.commands == [
        (
            [
                "agent",
                "list",
                "--workspace-id",
                "workspace-general",
                "--include-archived",
                "--output",
                "json",
            ],
            "system-token",
        ),
        (
            [
                "agent",
                "create",
                "--workspace-id",
                "workspace-general",
                "--name",
                "bladeai",
                "--runtime-id",
                "rt-bladeai",
                "--visibility",
                "workspace",
                "--max-concurrent-tasks",
                "50",
                "--output",
                "json",
            ],
            "system-token",
        ),
        (
            ["agent", "list", "--workspace-id", "workspace-general", "--output", "json"],
            "system-token",
        ),
    ]


def test_runtime_provider_matching_uses_exact_provider(monkeypatch) -> None:
    monkeypatch.setenv("MULTICA_SYSTEM_TOKEN", "system-token")
    monkeypatch.setattr(
        prod_workspaces,
        "_multica_api_json",
        lambda **kwargs: {
            "data": [
                {"id": "rt-name-only", "display_name": "Blade AI Runtime"},
                {"id": "rt-provider", "provider": "Bladeai"},
            ]
        },
    )

    runtime_id = prod_workspaces._runtime_id_for_provider(
        "bladeai",
        user_token="system-token",
        workspace_id="workspace-1",
    )

    assert runtime_id == "rt-provider"


def test_delete_workspace_member_uses_system_member_api(monkeypatch) -> None:
    system_api_calls: list[dict[str, object]] = []
    monkeypatch.setattr(
        prod_workspaces,
        "_resolve_user_token_for_workspace",
        lambda workspace_id, *, auth: "user-token",
    )
    monkeypatch.setattr(
        prod_workspaces,
        "_multica_system_api_json",
        lambda **kwargs: system_api_calls.append(kwargs) or {},
    )

    payload = prod_workspaces.delete_workspace_member(
        "workspace-1",
        "member-1",
        auth=_auth("user-a"),
    )

    assert payload == {"ok": True}
    assert system_api_calls == [
        {
            "method": "DELETE",
            "path": "/api/system/workspaces/workspace-1/members/member-1",
        },
    ]


def test_archive_workspace_agent_uses_agent_archive(monkeypatch) -> None:
    service = _FakeWorkspaceCreateService()
    monkeypatch.setenv("MULTICA_SYSTEM_TOKEN", "system-token")
    monkeypatch.setattr(prod_workspaces, "get_agent_platform_service", lambda: service)
    monkeypatch.setattr(
        prod_workspaces,
        "_resolve_user_token_for_workspace",
        lambda workspace_id, *, auth: "user-token",
    )

    payload = prod_workspaces.archive_workspace_agent("workspace-1", "agent-1", auth=_auth("user-a"))

    assert payload == {"ok": True}
    assert service.commands == [
        (["--workspace-id", "workspace-1", "agent", "archive", "agent-1"], "system-token"),
    ]


def test_connect_workspace_agent_restores_archived_same_name(monkeypatch) -> None:
    service = _FakeWorkspaceCreateService()

    def fake_run_command_json(args: list[str], *, user_token: str):
        service.commands.append((args, user_token))
        if args == [
            "agent",
            "list",
            "--workspace-id",
            "workspace-1",
            "--include-archived",
            "--output",
            "json",
        ]:
            return {
                "items": [
                    {
                        "id": "archived-agent-1",
                        "name": "Workspace Agent",
                        "archived": True,
                    }
                ]
            }
        if args == ["agent", "list", "--workspace-id", "workspace-1", "--output", "json"]:
            return {
                "items": [
                    {
                        "id": "archived-agent-1",
                        "name": "Workspace Agent",
                        "custom_env": {
                            "BLADEAI_SOLUTION_ID": "solution-1",
                            "BLADEAI_BIZ_ROLE_ID": "role-1",
                        },
                    }
                ]
            }
        raise AssertionError(f"unexpected args: {args}")

    service.run_command_json = fake_run_command_json  # type: ignore[method-assign]
    monkeypatch.setattr(prod_workspaces, "get_agent_platform_service", lambda: service)
    monkeypatch.setattr(prod_workspaces, "get_agent_biz_role_store", lambda: _FakeAgentBizRoleStore())
    monkeypatch.setattr(
        prod_workspaces,
        "_resolve_user_token_for_workspace",
        lambda workspace_id, *, auth: "user-token",
    )
    monkeypatch.setenv("MULTICA_SYSTEM_TOKEN", "system-token")

    payload = prod_workspaces.connect_workspace_agent(
        "workspace-1",
        prod_workspaces.WorkspaceAgentConnectRequest(agent_id="record-1"),
        auth=_auth("user-a"),
    )

    assert payload["agent_id"] == "archived-agent-1"
    assert service.commands == [
        (
            [
                "agent",
                "list",
                "--workspace-id",
                "workspace-1",
                "--include-archived",
                "--output",
                "json",
            ],
            "system-token",
        ),
        (
            ["--workspace-id", "workspace-1", "agent", "restore", "archived-agent-1"],
            "system-token",
        ),
        (
            ["agent", "list", "--workspace-id", "workspace-1", "--output", "json"],
            "system-token",
        ),
    ]
