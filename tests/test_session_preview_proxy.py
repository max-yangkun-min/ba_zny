from __future__ import annotations

from starlette.requests import Request

from blade_agent.server.routes._session_preview_proxy import (
    build_preview_proxy_target,
    inject_preview_selection_bridge,
    preview_requires_proxy,
)


def _request(path: str) -> Request:
    return Request(
        {
            "type": "http",
            "method": "GET",
            "path": path.split("?", 1)[0],
            "query_string": path.split("?", 1)[1].encode() if "?" in path else b"",
            "headers": [],
        }
    )


def test_preview_proxy_drops_auth_token_from_upstream_query() -> None:
    target = build_preview_proxy_target(
        21075,
        "orders/index.html",
        _request("/proxy?token=secret&page=1&filter=a"),
    )

    assert target == "http://127.0.0.1:21075/orders/index.html?page=1&filter=a"


def test_preview_proxy_injects_page_selection_bridge_into_html() -> None:
    html = "<html><body><main>客户管理</main></body></html>"

    injected = inject_preview_selection_bridge(html)

    assert "main>客户管理</main>" in injected
    assert "__bladePreviewSelectionBridgeInstalled" in injected
    assert "blade:pageElementSelected" in injected
    assert "拖拽框选一组内容" in injected
    assert "selectionMode = \"group\"" in injected
    assert injected.index("__bladePreviewSelectionBridgeInstalled") < injected.index("</body>")


def test_preview_proxy_does_not_inject_bridge_twice() -> None:
    html = inject_preview_selection_bridge("<html><body>hello</body></html>")

    reinjected = inject_preview_selection_bridge(html)

    assert reinjected == html


def test_preview_probe_requires_proxy_when_embedding_is_denied() -> None:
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
