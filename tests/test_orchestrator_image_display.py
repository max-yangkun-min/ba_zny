"""Current-user image policy and historical display through the runner boundary."""
from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from blade_agent.host.engine import Engine
from blade_agent.host.llm import EngineConfig
from blade_agent.host.orchestrator import multimodal_policy
from blade_agent.host.sessions import SessionManager
from blade_agent.server import deps
from blade_agent.server.routes import internal_runner
from tests._helpers.engine import _StubLLM
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import (
    go_replay_baseline_binary as go_replay_baseline_binary,
    make_context_engine,
    run_go_context_turn,
)


# Catalog reads are local; actual Go execution and model messages remain real.
pytestmark = pytest.mark.usefixtures("offline_model_metadata")


@pytest.mark.asyncio
async def test_gateway_multimodal_policy_uses_session_api_key(monkeypatch, tmp_path):
    engine = Engine(
         tmp_path / "workspace",
        EngineConfig(model="gateway-model", base_url="", api_key="startup-key",
                     model_auth_mode="current_user", supports_vision=True),
        llm_client=_StubLLM(),
    )
    bind_offline_history(engine.session_manager)
    sid = engine.create_session("intent", user_id="alice")
    from tests._helpers.sandbox import use_bss_sandbox_for_test
    use_bss_sandbox_for_test(engine, sid)
    captured = []

    def capabilities(*, base_url, api_key):
        captured.append((base_url, api_key))
        return SimpleNamespace(resolve_model_id=lambda model: model,
                               supports_image=lambda model, **kwargs: True)

    # Capability resolution remains a real business function; only its remote
    # catalog read and the durable credential store are isolated.
    monkeypatch.setattr(multimodal_policy, "fetch_model_capabilities", capabilities)
    monkeypatch.setattr(deps, "_api_key_store", SimpleNamespace(first_active_v3_plaintext=lambda uid: "session-pat" if uid == "alice" else None))
    monkeypatch.setattr(deps, "compose_blade_cli_env", lambda *args, **kwargs: {})
    monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda _: None))
    lookup = internal_runner.RunLookup(session_id=sid, user_id="alice", input=internal_runner.ChatInput(message="hello"))
    spec = internal_runner._run_spec(engine, lookup)
    credential = await internal_runner.get_credential(lookup, engine=engine)
    assert captured and all(key == "session-pat" for _, key in captured)
    assert credential["llm_api_key"] == "session-pat"
    assert spec["provider"]["supports_vision"] is True
    assert "session-pat" not in json.dumps(spec)


@pytest.mark.asyncio
@pytest.mark.process
async def test_runner_preserves_image_assets_for_text_model(monkeypatch, tmp_path, go_replay_baseline_binary):
    from tests.test_image_assets import inline, picture

    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    bind_offline_history(manager)
    manager.create_session("session-1", "intent", user_id="user-1", memory_enabled=False)
    engine = make_context_engine(tmp_path, manager)
    engine.apply_model_configs([EngineConfig(model="test-model", supports_vision=False, model_auth_mode="none")], default_model="test-model")
    result = await run_go_context_turn(
        engine, go_replay_baseline_binary, "session-1",
        [{"type": "text", "text": "请看这张图"}, inline(picture((32, 16)))],
        "assistant-output", monkeypatch,
    )
    assert result["records"][-1]["status"] == "completed"
    stored = next(record["message"] for record in result["records"]
                  if record["kind"] == "message" and record.get("message", {}).get("role") == "user"
                  and isinstance(record["message"].get("_display_content"), list))
    display = stored["_display_content"]
    assert display[0] == {"type": "text", "text": "请看这张图"}
    assert display[1]["image_url"]["url"].startswith("/api/sessions/session-1/media/")
    assert "data:image" not in str(stored)
    model_messages = json.dumps(result["messages"], ensure_ascii=False)
    assert "请看这张图" in model_messages
    assert "当前模型不支持图片输入" in model_messages
    assert '"type": "image_url"' not in model_messages
    assert "data:image" not in model_messages


@pytest.mark.asyncio
@pytest.mark.process
@pytest.mark.parametrize("vision", [True, False], ids=["vision", "text-only"])
async def test_uploaded_image_marker_uses_current_workspace(
    monkeypatch, tmp_path, go_replay_baseline_binary, vision,
):
    """The web clients upload files then send this text marker, not a data URL."""
    from tests.test_image_assets import picture

    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    bind_offline_history(manager)
    manager.create_session("session-1", "intent", user_id="user-1", memory_enabled=False)
    engine = make_context_engine(tmp_path, manager)
    engine.apply_model_configs([EngineConfig(model="test-model", model_auth_mode="none", supports_vision=vision)], default_model="test-model")
    monkeypatch.setattr(multimodal_policy, "fetch_model_capabilities", lambda **kwargs: SimpleNamespace(
        resolve_model_id=lambda model: model, supports_image=lambda model, **kwargs: vision,
    ))
    workspace = manager.sandbox_workspace_for_session("session-1")
    workspace.mkdir(parents=True, exist_ok=True)
    (workspace / "chart.png").write_bytes(picture((32, 16)))
    message = "请看图片\n\n[附件: chart.png] 已上传到工作区路径: chart.png"
    result = await run_go_context_turn(engine, go_replay_baseline_binary, "session-1", message, "done", monkeypatch)
    user_messages = [item for item in result["messages"] if item.get("role") == "user"]
    encoded_model = json.dumps(user_messages, ensure_ascii=False)
    if vision:
        assert '"type": "image_url"' in encoded_model
        assert "data:image/" in encoded_model
        persisted = json.dumps([record for record in result["records"] if record["kind"] == "message"], ensure_ascii=False)
        assert "/api/sessions/session-1/media/" in persisted
        assert "data:image/" not in persisted
    else:
        assert "[图片未发送给模型: chart.png]" in encoded_model
        assert "当前模型不支持图片输入" in encoded_model
        assert '"type": "image_url"' not in encoded_model
