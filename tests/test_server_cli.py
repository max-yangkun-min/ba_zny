from __future__ import annotations

from blade_agent.server import cli


def test_cli_uses_fixed_host_and_port(monkeypatch) -> None:
    called: dict[str, object] = {}

    def fake_run(*args, **kwargs) -> None:
        called["args"] = args
        called["kwargs"] = kwargs

    monkeypatch.setattr("uvicorn.run", fake_run)

    cli.main()

    assert called["kwargs"]["host"] == "0.0.0.0"
    assert called["kwargs"]["port"] == 8020
    assert called["kwargs"].get("reload") in (None, False)
