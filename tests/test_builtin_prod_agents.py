from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.host import db
from blade_agent.host.agent_biz_role.store import AgentBizRoleStore
from blade_agent.host.db_models import AgentBizRole, AgentBizRoleSolution
from blade_agent.server import prod_agent_roles
from blade_agent.server.routes import chat_rooms, prod_agents


@pytest.fixture
def catalog(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    path = tmp_path / "roles.db"
    engine = db.get_engine(path)
    for table in (AgentBizRoleSolution.__table__, AgentBizRole.__table__):
        table.create(engine, checkfirst=True)
    store = AgentBizRoleStore(path)
    setup = tmp_path / "setup"
    setup.mkdir()
    (setup / "AGENTS.md.j2").write_text("Help the user.")
    (setup / "init").mkdir()
    (setup / "init" / "run.sh").write_text("echo ready")
    skills = setup / "skills" / "report"
    skills.mkdir(parents=True)
    (skills / "SKILL.md").write_text("Write a report.")
    solution = SimpleNamespace(
        id="office",
        name="办公",
        initial_mode="executing",
        layout_type="default",
        roles=[SimpleNamespace(id="writer", name="写作", setup_dir=setup)],
    )
    monkeypatch.setattr(prod_agent_roles, "get_agent_biz_role_store", lambda: store)
    monkeypatch.setattr(
        prod_agent_roles,
        "get_engine",
        lambda: SimpleNamespace(
            session_manager=SimpleNamespace(workspace=tmp_path),
            solution_registry=SimpleNamespace(list_all=lambda: [solution]),
        ),
    )
    return store


def test_startup_catalog_is_shared_by_owner_and_eight_peers(catalog, monkeypatch):
    calls = []
    sync = catalog.sync_builtin_solutions
    monkeypatch.setattr(
        catalog,
        "sync_builtin_solutions",
        lambda items: (calls.append(items), sync(items))[1],
    )
    monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "1")
    prod_agent_roles.prepare_builtin_solutions()
    monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER")
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://daemon")
    for _ in range(8):
        prod_agent_roles.prepare_builtin_solutions()
    assert len(calls) == 1
    assert calls[0][0]["role_ids"] == ["writer"]


def test_user_gets_complete_roles_on_demand_without_changing_existing(catalog):
    prod_agent_roles.prepare_builtin_solutions()
    assert prod_agent_roles._sync_builtin_prod_agents_for_user("user-a") == 1
    record = catalog.list_for_user("user-a")[0]
    assert record.agent_template == "Help the user."
    assert record.init_script == "echo ready"
    assert record.skills == ["report"]
    assert record.skills_data_raw == {"report": "Write a report."}
    catalog.set_instantiation_result(
        record.id,
        user_id="user-a",
        instantiated=True,
        instantiated_agent_id="agent-a",
        instantiate_error=None,
    )
    assert prod_agent_roles._sync_builtin_prod_agents_for_user("user-a") == 0
    kept = catalog.list_for_user("user-a")
    assert len(kept) == 1
    assert kept[0].id == record.id
    assert kept[0].instantiated_agent_id == "agent-a"
    assert prod_agent_roles._sync_builtin_prod_agents_for_user("user-b") == 1
    assert catalog.list_for_user("user-b")[0].id != record.id


@pytest.mark.parametrize("first", ["group", "assistant"])
def test_both_role_lists_prepare_roles_when_visited_first(catalog, monkeypatch, first):
    monkeypatch.setattr(chat_rooms, "_require_member", lambda *args: None)
    monkeypatch.setattr(
        prod_agents,
        "get_agent_platform_service",
        lambda: SimpleNamespace(run_command_json=lambda *args, **kwargs: {"items": []}),
    )

    def group_ids():
        return {
            item["agent_ref"]
            for item in chat_rooms.list_agent_candidates("room", "user-a")["items"]
        }

    def assistant_ids():
        return {
            item["id"]
            for item in prod_agents.list_prod_agents(SimpleNamespace(user_id="user-a"))[
                "items"
            ]
        }

    assert catalog.list_for_user("user-a") == []
    initial = group_ids() if first == "group" else assistant_ids()
    record = catalog.list_for_user("user-a")[0]
    assert record.id in initial
    assert group_ids() == assistant_ids()
    assert len(catalog.list_for_user("user-a")) == 1
