from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.routing import APIRoute
from starlette.requests import Request

from blade_agent.server.routes import session_assets
from blade_agent.server.routes.session_assets import (
    LimitedSolutionBodyRoute,
    UploadSolutionRequest,
    _bounded_request,
    delete_solution_asset,
    upload_solution_asset,
)


def test_upload_solution_route_limits_body_before_validation() -> None:
    route = next(
        route
        for route in session_assets.router.routes
        if isinstance(route, APIRoute) and route.path.endswith("/solutions")
    )
    assert isinstance(route, LimitedSolutionBodyRoute)


def make_request(chunks: list[bytes], content_length: int | None = None) -> Request:
    messages = [
        {"type": "http.request", "body": chunk, "more_body": index < len(chunks) - 1}
        for index, chunk in enumerate(chunks)
    ]

    async def receive():
        return messages.pop(0)

    headers = (
        []
        if content_length is None
        else [(b"content-length", str(content_length).encode())]
    )
    return Request(
        {"type": "http", "method": "POST", "path": "/", "headers": headers}, receive
    )


@pytest.mark.asyncio
async def test_upload_solution_asset_passes_text_files_to_store(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    received: tuple[str, list[tuple[str, str]]] | None = None

    class FakeStore:
        async def upload_solution_files(
            self,
            user_id: str,
            files: list[tuple[str, str]],
        ):
            nonlocal received
            received = (user_id, files)
            return SimpleNamespace(
                asset_id="asset-1",
                solution_id="resume-assistant",
                roles=["resume-writer"],
                expires_at="2030-01-01T00:00:00+00:00",
            )

    monkeypatch.setattr(
        session_assets,
        "get_engine",
        lambda: SimpleNamespace(session_asset_store=FakeStore()),
    )
    body = UploadSolutionRequest.model_validate(
        {
            "files": [
                {"path": "solution.yaml", "content": "id: resume-assistant"},
                {"path": "roles/resume-writer/AGENTS.md.j2", "content": "写简历"},
            ]
        }
    )

    result = await upload_solution_asset(
        body,
        SimpleNamespace(user_id="user-1"),  # type: ignore[arg-type]
    )

    assert received == (
        "user-1",
        [
            ("solution.yaml", "id: resume-assistant"),
            ("roles/resume-writer/AGENTS.md.j2", "写简历"),
        ],
    )
    assert result.asset_id == "asset-1"


@pytest.mark.asyncio
async def test_delete_solution_asset_uses_authenticated_owner(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    received: tuple[str, str] | None = None

    class FakeStore:
        async def delete_asset(self, user_id: str, asset_id: str) -> bool:
            nonlocal received
            received = (user_id, asset_id)
            return True

    monkeypatch.setattr(
        session_assets,
        "get_engine",
        lambda: SimpleNamespace(session_asset_store=FakeStore()),
    )

    result = await delete_solution_asset(
        "asset-1",
        SimpleNamespace(user_id="user-1"),  # type: ignore[arg-type]
    )

    assert result.deleted is True
    assert received == ("user-1", "asset-1")


@pytest.mark.asyncio
async def test_upload_solution_asset_rejects_content_length_before_reading(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(session_assets, "MAX_SOLUTION_REQUEST_BYTES", 8)
    request = make_request([], content_length=9)

    with pytest.raises(HTTPException) as exc_info:
        _bounded_request(request)

    assert exc_info.value.status_code == 413


@pytest.mark.asyncio
async def test_upload_solution_asset_rejects_chunked_body_before_json_parsing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(session_assets, "MAX_SOLUTION_REQUEST_BYTES", 8)
    request = make_request([b'{"files"', b":[]}"])

    with pytest.raises(HTTPException) as exc_info:
        await _bounded_request(request).body()

    assert exc_info.value.status_code == 413
