"""Solution discovery routes."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from blade_agent.host.solutions import Solution, SolutionNotFound
from blade_agent.server.deps import get_engine

from fastapi import APIRouter, HTTPException
from fastapi.responses import PlainTextResponse

router = APIRouter(prefix="/api/solutions", tags=["solutions"])


def _solution_to_manifest_subset(solution: Solution) -> dict[str, Any]:
    return {
        "id": solution.id,
        "name": solution.name,
        "version": solution.version,
        "description": solution.description,
        "layout_type": solution.layout_type,
        "initial_message": solution.initial_message,
        "data": solution.data,
    }


@router.get("")
def list_solutions() -> dict[str, list[dict[str, Any]]]:
    engine = get_engine()
    solution_registry = getattr(
        engine,
        "solution_registry",
        getattr(engine, "_solution_registry", None),
    )
    if solution_registry is None:
        raise HTTPException(500, "Solution registry is not available")
    return {
        "items": [
            _solution_to_manifest_subset(solution)
            for solution in solution_registry.list_all()
        ]
    }


@router.get("/{solution_id}/files/{file_path:path}")
def get_solution_file(solution_id: str, file_path: str) -> PlainTextResponse:
    solution = _get_solution(solution_id)
    resolved = _resolve_solution_file_path(solution, file_path)
    try:
        media_type = "application/json" if resolved.suffix == ".json" else "text/plain"
        return PlainTextResponse(
            resolved.read_text(encoding="utf-8"),
            media_type=media_type,
        )
    except OSError as exc:
        raise HTTPException(404, f"solution file not found: {file_path}") from exc


def _get_solution(solution_id: str) -> Solution:
    engine = get_engine()
    solution_registry = getattr(
        engine,
        "solution_registry",
        getattr(engine, "_solution_registry", None),
    )
    if solution_registry is None:
        raise HTTPException(500, "Solution registry is not available")
    try:
        return solution_registry.get(solution_id)
    except SolutionNotFound as exc:
        raise HTTPException(404, str(exc)) from exc


def _resolve_solution_file_path(solution: Solution, file_path: str) -> Path:
    candidate = Path(file_path)
    if candidate.is_absolute():
        raise HTTPException(422, "solution file path must be relative")
    resolved = (solution.source_dir / candidate).resolve()
    try:
        resolved.relative_to(solution.source_dir)
    except ValueError as exc:
        raise HTTPException(
            422, "solution file path must stay within the solution"
        ) from exc
    if resolved.is_dir():
        raise HTTPException(404, f"solution file not found: {file_path}")
    return resolved
