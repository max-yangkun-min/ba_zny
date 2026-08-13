from __future__ import annotations

from blade_agent.server.routes._session_preview_probe import preview_requires_proxy


def test_preview_probe_detects_headers_that_block_embedding() -> None:
    assert preview_requires_proxy(
        {"x-frame-options": "DENY"},
        parent_origin="https://blade.example.com",
        target_origin="https://blade.example.com:21075",
    )
    assert preview_requires_proxy(
        {"content-security-policy": "default-src 'self'; frame-ancestors 'none'"},
        parent_origin="https://blade.example.com",
        target_origin="https://blade.example.com:21075",
    )


def test_preview_probe_allows_the_declared_parent_origin() -> None:
    assert not preview_requires_proxy(
        {"content-security-policy": "frame-ancestors https://blade.example.com"},
        parent_origin="https://blade.example.com",
        target_origin="https://blade.example.com:21075",
    )
