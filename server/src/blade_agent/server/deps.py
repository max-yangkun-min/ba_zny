"""Shared dependencies: Engine singleton, background session registry, auth."""

from __future__ import annotations

import asyncio
from pathlib import Path

from fastapi import Request

from blade_agent.host import Engine, EngineConfig
from blade_agent.host.memory import Mem0Client
from blade_agent.host.skills.source_paths import SkillSourceConfig
from blade_agent.host.quick_scenarios import QuickScenarioStore
from blade_agent.host.software_factory import ModuleBlueprint, SoftwareFactoryStore
from blade_agent.host.vibe_coding import VibeCodingConfigStore

from .api_key_middleware import LastUsedBuffer
from .api_keys import ApiKeyStore
from .auth import AuthenticatedUser, UserDB
from .auth_setup import authenticate_request, init_auth

_engine: Engine | None = None
_user_db: UserDB | None = None
_vibe_coding_store: VibeCodingConfigStore | None = None
_quick_scenario_store: QuickScenarioStore | None = None
_software_factory_store: SoftwareFactoryStore | None = None
_api_key_store: ApiKeyStore | None = None
_api_key_last_used_buffer: LastUsedBuffer | None = None
_background_sessions: dict[str, asyncio.Task] = {}


def init_deps(
    workspace: Path,
    skill_config: SkillSourceConfig,
    *,
    memory_client: Mem0Client | None = None,
) -> None:
    global _engine, _user_db, _vibe_coding_store, _quick_scenario_store, _software_factory_store
    global _api_key_store, _api_key_last_used_buffer
    config = EngineConfig()
    _engine = Engine(
        skill_source_paths=skill_config.source_paths,
        workspace_path=workspace,
        config=config,
        download_cache_path=skill_config.download_cache_path,
        memory_client=memory_client,
    )
    _user_db = UserDB(workspace / ".sessions.db")
    _vibe_coding_store = VibeCodingConfigStore(workspace / ".sessions.db")
    _quick_scenario_store = QuickScenarioStore(workspace / ".sessions.db")
    _software_factory_store = SoftwareFactoryStore(
        workspace / ".sessions.db",
        module_blueprints=_software_factory_module_blueprints(_engine),
    )
    _api_key_store = ApiKeyStore(workspace / ".sessions.db")
    _api_key_last_used_buffer = LastUsedBuffer()
    init_auth(_user_db)


def _software_factory_module_blueprints(engine: Engine) -> tuple[ModuleBlueprint, ...]:
    registry = getattr(engine, "solution_registry", getattr(engine, "_solution_registry", None))
    if registry is None:
        raise RuntimeError("Solution registry is not available")
    matches: list[tuple[ModuleBlueprint, ...]] = []
    for solution in registry.list_all():
        software_factory_data = (solution.data or {}).get("software_factory")
        if not isinstance(software_factory_data, dict):
            continue
        blueprints = software_factory_data.get("module_blueprints")
        if not isinstance(blueprints, list):
            continue
        parsed: list[ModuleBlueprint] = []
        for item in blueprints:
            if not isinstance(item, dict):
                continue
            key = item.get("key")
            name = item.get("name")
            required = item.get("required")
            order_index = item.get("order_index")
            if (
                isinstance(key, str)
                and key.strip()
                and isinstance(name, str)
                and name.strip()
                and isinstance(required, bool)
                and isinstance(order_index, int)
                and not isinstance(order_index, bool)
            ):
                parsed.append(
                    ModuleBlueprint(
                        key=key.strip(),
                        name=name.strip(),
                        required=required,
                        order_index=order_index,
                    )
                )
        if parsed:
            matches.append(tuple(parsed))
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        raise RuntimeError("Multiple software factory module blueprint setups are available")
    raise RuntimeError("Software factory module blueprint setup is not available")


def get_engine() -> Engine:
    assert _engine is not None, "Engine not initialized"
    return _engine


def get_user_db() -> UserDB:
    assert _user_db is not None, "UserDB not initialized"
    return _user_db


def get_vibe_coding_store() -> VibeCodingConfigStore:
    assert _vibe_coding_store is not None, "VibeCodingConfigStore not initialized"
    return _vibe_coding_store


def get_quick_scenario_store() -> QuickScenarioStore:
    assert _quick_scenario_store is not None, "QuickScenarioStore not initialized"
    return _quick_scenario_store


def get_software_factory_store() -> SoftwareFactoryStore:
    assert _software_factory_store is not None, "SoftwareFactoryStore not initialized"
    return _software_factory_store


def get_background_sessions() -> dict[str, asyncio.Task]:
    return _background_sessions


def get_api_key_store() -> ApiKeyStore:
    assert _api_key_store is not None, "ApiKeyStore not initialized"
    return _api_key_store


def get_api_key_last_used_buffer() -> LastUsedBuffer:
    assert _api_key_last_used_buffer is not None, "ApiKey last_used buffer not initialized"
    return _api_key_last_used_buffer


async def get_current_auth(request: Request) -> AuthenticatedUser:
    return await authenticate_request(request)


async def get_current_user_id(request: Request) -> str:
    return (await authenticate_request(request)).user_id


async def get_current_user_id_with_query_token(request: Request) -> str:
    return (await authenticate_request(request, allow_query_token=True)).user_id
