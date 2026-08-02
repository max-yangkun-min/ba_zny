"""Dynamic Solution layout build and asset routes."""

from __future__ import annotations

import json
import mimetypes
import queue
import threading
from collections.abc import Iterator

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse, StreamingResponse

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_current_auth_with_query_token, get_engine
from blade_agent.server.solution_layout_builder import (
    SolutionLayoutBuildError,
    build_solution_layout,
    get_cached_solution_layout,
    resolve_layout_asset,
    solution_has_layout,
)
from blade_agent.host.solutions.user_solution import load_user_solution_lenient

from .sessions import _get_owned_session, _get_readable_session

router = APIRouter(tags=["solution-layouts"])


@router.get("/api/solutions/{solution_id}/layout/manifest")
def get_solution_layout_manifest(
    solution_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, object]:
    del auth
    solution = _get_solution(solution_id)
    if not solution_has_layout(solution):
        raise HTTPException(404, f"solution {solution_id!r} does not define a layout directory")
    try:
        return build_solution_layout(solution).to_manifest()
    except SolutionLayoutBuildError as exc:
        raise HTTPException(500, str(exc)) from exc


@router.post("/api/solutions/{solution_id}/layout/build")
def rebuild_solution_layout(
    solution_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, object]:
    del auth
    solution = _get_solution(solution_id)
    if not solution_has_layout(solution):
        raise HTTPException(404, f"solution {solution_id!r} does not define a layout directory")
    try:
        return build_solution_layout(solution, force=True).to_manifest()
    except SolutionLayoutBuildError as exc:
        raise HTTPException(500, str(exc)) from exc


@router.get("/api/solutions/{solution_id}/layout/build-stream")
def stream_solution_layout_build(
    solution_id: str,
    force: bool = False,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> StreamingResponse:
    del auth
    solution = _get_solution(solution_id)
    if not solution_has_layout(solution):
        raise HTTPException(404, f"solution {solution_id!r} does not define a layout directory")
    return _build_stream_response(solution, force=force)


@router.get("/api/solutions/{solution_id}/layout/assets/{build_id}/{file_path:path}")
async def get_solution_layout_asset(
    solution_id: str,
    build_id: str,
    file_path: str,
    auth: AuthenticatedUser = Depends(get_current_auth_with_query_token),
) -> FileResponse:
    del auth
    solution = _get_solution(solution_id)
    try:
        resolved = resolve_layout_asset(solution, build_id, file_path)
    except FileNotFoundError as exc:
        raise HTTPException(404, "layout asset not found") from exc
    except SolutionLayoutBuildError as exc:
        raise HTTPException(422, str(exc)) from exc
    media_type = mimetypes.guess_type(resolved.name)[0] or "application/octet-stream"
    return FileResponse(
        resolved,
        media_type=media_type,
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )


@router.get("/api/sessions/{session_id}/solution-layout/manifest")
def get_session_solution_layout_manifest(
    session_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, object]:
    solution = _get_session_solution(session_id, auth.user_id, readable=True)
    if not solution_has_layout(solution):
        raise HTTPException(404, f"session {session_id!r} does not define a layout directory")
    try:
        build = get_cached_solution_layout(solution)
        if build is None:
            solution = _get_session_solution(session_id, auth.user_id)
            build = build_solution_layout(solution)
        return build.to_manifest(
            asset_base=f"/api/sessions/{session_id}/solution-layout/assets/{build.build_id}",
        )
    except SolutionLayoutBuildError as exc:
        raise HTTPException(500, str(exc)) from exc


@router.post("/api/sessions/{session_id}/solution-layout/build")
def rebuild_session_solution_layout(
    session_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, object]:
    solution = _get_session_solution(session_id, auth.user_id)
    if not solution_has_layout(solution):
        raise HTTPException(404, f"session {session_id!r} does not define a layout directory")
    try:
        build = build_solution_layout(solution, force=True)
        return build.to_manifest(
            asset_base=f"/api/sessions/{session_id}/solution-layout/assets/{build.build_id}",
        )
    except SolutionLayoutBuildError as exc:
        raise HTTPException(500, str(exc)) from exc


@router.get("/api/sessions/{session_id}/solution-layout/build-stream")
def stream_session_solution_layout_build(
    session_id: str,
    force: bool = False,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> StreamingResponse:
    solution = _get_session_solution(
        session_id,
        auth.user_id,
        readable=not force,
    )
    if not solution_has_layout(solution):
        raise HTTPException(404, f"session {session_id!r} does not define a layout directory")
    if not force:
        try:
            cached_build = get_cached_solution_layout(solution)
        except SolutionLayoutBuildError as exc:
            raise HTTPException(500, str(exc)) from exc
        if cached_build is not None:
            return _cached_build_stream_response(
                cached_build,
                asset_base_template=(
                    f"/api/sessions/{session_id}/solution-layout/assets/{{build_id}}"
                ),
            )
        solution = _get_session_solution(session_id, auth.user_id)
    return _build_stream_response(
        solution,
        force=force,
        asset_base_template=f"/api/sessions/{session_id}/solution-layout/assets/{{build_id}}",
    )


@router.get("/api/sessions/{session_id}/solution-layout/assets/{build_id}/{file_path:path}")
async def get_session_solution_layout_asset(
    session_id: str,
    build_id: str,
    file_path: str,
    auth: AuthenticatedUser = Depends(get_current_auth_with_query_token),
) -> FileResponse:
    solution = _get_session_solution(session_id, auth.user_id, readable=True)
    resolved = _resolve_session_layout_asset(solution, build_id, file_path)
    media_type = mimetypes.guess_type(resolved.name)[0] or "application/octet-stream"
    return FileResponse(
        resolved,
        media_type=media_type,
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )


def _resolve_session_layout_asset(solution, build_id: str, file_path: str):
    try:
        cached_build = get_cached_solution_layout(solution)
        if cached_build is None or cached_build.build_id != build_id:
            raise FileNotFoundError(build_id)
        resolved = resolve_layout_asset(solution, build_id, file_path)
    except FileNotFoundError as exc:
        raise HTTPException(404, "layout asset not found") from exc
    except SolutionLayoutBuildError as exc:
        raise HTTPException(422, str(exc)) from exc
    return resolved


def _get_solution(solution_id: str):
    engine = get_engine()
    try:
        return engine.solution_registry.get(solution_id)
    except Exception as exc:
        raise HTTPException(404, str(exc)) from exc


def _get_session_solution(session_id: str, user_id: str, *, readable: bool = False):
    engine = get_engine()
    session = (
        _get_readable_session(engine, session_id, user_id)
        if readable
        else _get_owned_session(engine, session_id, user_id)
    )
    sandbox = engine.get_session_sandbox(session_id).resolve()
    solution = None
    if getattr(session, "solution_id", None) == "solution_generate":
        solution = load_user_solution_lenient(sandbox / "solution_name")
    if solution is None:
        solution = engine.get_session_solution(session_id)
    if solution is None:
        raise HTTPException(404, f"session {session_id!r} does not define a solution")
    return solution


def _build_stream_response(
    solution,
    *,
    force: bool,
    asset_base_template: str | None = None,
) -> StreamingResponse:
    events: queue.Queue[tuple[str, dict[str, object]] | None] = queue.Queue()

    def emit(event: str, payload: dict[str, object]) -> None:
        events.put((event, payload))

    def run_build() -> None:
        try:
            build = build_solution_layout(
                solution,
                force=force,
                log=lambda level, message: emit("log", {"level": level, "message": message}),
            )
            asset_base = (
                asset_base_template.format(build_id=build.build_id)
                if asset_base_template is not None
                else None
            )
            manifest = build.to_manifest(asset_base=asset_base)
            emit("manifest", manifest)
            emit("ready", {"build_id": build.build_id, "cached": build.cached})
        except SolutionLayoutBuildError as exc:
            emit("build_error", {"message": str(exc)})
        except Exception as exc:  # pragma: no cover - defensive route boundary
            emit("build_error", {"message": f"业务界面编译失败：{exc}"})
        finally:
            events.put(None)

    thread = threading.Thread(target=run_build, daemon=True)
    thread.start()

    def iter_events() -> Iterator[str]:
        yield _sse_event("log", {"level": "info", "message": "开始编译业务界面。"})
        while True:
            item = events.get()
            if item is None:
                break
            event, payload = item
            yield _sse_event(event, payload)

    return StreamingResponse(
        iter_events(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


def _cached_build_stream_response(
    build,
    *,
    asset_base_template: str,
) -> StreamingResponse:
    asset_base = asset_base_template.format(build_id=build.build_id)
    manifest = build.to_manifest(asset_base=asset_base)

    def iter_events() -> Iterator[str]:
        yield _sse_event("log", {"level": "info", "message": "业务界面已编译，使用缓存。"})
        yield _sse_event("manifest", manifest)
        yield _sse_event("ready", {"build_id": build.build_id, "cached": True})

    return StreamingResponse(
        iter_events(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


def _sse_event(event: str, payload: dict[str, object]) -> str:
    return f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"
