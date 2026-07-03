"""resolve_bootstrap_model 的模型解析优先级测试。"""

from __future__ import annotations

from blade_agent.server.model_options import ModelOption
from blade_agent.server.routes import _agent_board_bootstrap as bootstrap
from blade_agent.server.routes.config import ModelsConfig


class _FakeUserDB:
    def __init__(self, preferred: str | None) -> None:
        self._preferred = preferred

    def get_preference(self, user_id: str, key: str) -> str | None:
        assert key == "preferred_model"
        return self._preferred


def _models_config(ids: list[str], default: str) -> ModelsConfig:
    return ModelsConfig(
        default=default,
        models=[ModelOption(id=model_id, label=model_id) for model_id in ids],
    )


def test_preferred_model_wins_when_available(monkeypatch) -> None:
    monkeypatch.setattr(bootstrap, "get_user_db", lambda: _FakeUserDB("gw/model-b"))
    monkeypatch.setattr(
        bootstrap,
        "get_models_config",
        lambda: _models_config(["gw/model-a", "gw/model-b"], "gw/model-a"),
    )
    assert bootstrap.resolve_bootstrap_model("u1") == "gw/model-b"


def test_stale_preferred_model_falls_back_to_default(monkeypatch) -> None:
    monkeypatch.setattr(bootstrap, "get_user_db", lambda: _FakeUserDB("gw/removed"))
    monkeypatch.setattr(
        bootstrap,
        "get_models_config",
        lambda: _models_config(["gw/model-a"], "gw/model-a"),
    )
    assert bootstrap.resolve_bootstrap_model("u1") == "gw/model-a"


def test_no_preference_uses_default(monkeypatch) -> None:
    monkeypatch.setattr(bootstrap, "get_user_db", lambda: _FakeUserDB(None))
    monkeypatch.setattr(
        bootstrap,
        "get_models_config",
        lambda: _models_config(["gw/model-a", "gw/model-b"], "gw/model-a"),
    )
    assert bootstrap.resolve_bootstrap_model("u1") == "gw/model-a"


def test_model_list_failure_falls_back_to_preferred(monkeypatch) -> None:
    monkeypatch.setattr(bootstrap, "get_user_db", lambda: _FakeUserDB("gw/model-b"))

    def _boom() -> ModelsConfig:
        raise RuntimeError("gateway unreachable")

    monkeypatch.setattr(bootstrap, "get_models_config", _boom)
    assert bootstrap.resolve_bootstrap_model("u1") == "gw/model-b"


def test_unresolved_auto_default_falls_back_to_preferred(monkeypatch) -> None:
    # MODEL_ID=auto 且网关模型发现失败时，get_models_config 回显字面量 auto
    monkeypatch.setattr(bootstrap, "get_user_db", lambda: _FakeUserDB("gw/model-b"))
    monkeypatch.setattr(
        bootstrap, "get_models_config", lambda: _models_config(["auto"], "auto")
    )
    assert bootstrap.resolve_bootstrap_model("u1") == "gw/model-b"


def test_unresolved_auto_default_without_preference_returns_none(monkeypatch) -> None:
    monkeypatch.setattr(bootstrap, "get_user_db", lambda: _FakeUserDB(None))
    monkeypatch.setattr(
        bootstrap, "get_models_config", lambda: _models_config(["auto"], "auto")
    )
    assert bootstrap.resolve_bootstrap_model("u1") is None


def test_auto_preference_is_ignored(monkeypatch) -> None:
    # 历史故障窗口期可能把字面量 auto 存成偏好
    monkeypatch.setattr(bootstrap, "get_user_db", lambda: _FakeUserDB("auto"))
    monkeypatch.setattr(
        bootstrap,
        "get_models_config",
        lambda: _models_config(["gw/model-a"], "gw/model-a"),
    )
    assert bootstrap.resolve_bootstrap_model("u1") == "gw/model-a"


def test_auto_preference_with_unresolved_default_returns_none(monkeypatch) -> None:
    monkeypatch.setattr(bootstrap, "get_user_db", lambda: _FakeUserDB("auto"))
    monkeypatch.setattr(
        bootstrap, "get_models_config", lambda: _models_config(["auto"], "auto")
    )
    assert bootstrap.resolve_bootstrap_model("u1") is None


def test_nothing_available_returns_none(monkeypatch) -> None:
    monkeypatch.setattr(bootstrap, "get_user_db", lambda: _FakeUserDB(None))
    monkeypatch.setattr(
        bootstrap, "get_models_config", lambda: _models_config([], "")
    )
    assert bootstrap.resolve_bootstrap_model("u1") is None
