"""Tests for SSL verification config parsing."""

from __future__ import annotations

import pytest

from blade_agent.host.llm.config import get_ssl_verify


def test_get_ssl_verify_defaults_to_false(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("SSL_VERIFY", raising=False)

    assert get_ssl_verify() is False


@pytest.mark.parametrize("value", ["true", "1", "yes", "on", " true "])
def test_get_ssl_verify_parses_true_values(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("SSL_VERIFY", value)

    assert get_ssl_verify() is True


@pytest.mark.parametrize("value", ["false", "0", "no", "off"])
def test_get_ssl_verify_parses_false_values(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("SSL_VERIFY", value)

    assert get_ssl_verify() is False
