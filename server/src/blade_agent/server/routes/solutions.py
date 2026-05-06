"""Solution discovery routes."""

from __future__ import annotations

from blade_agent.host.solutions import Solution
from blade_agent.server.deps import get_engine

from fastapi import APIRouter, HTTPException

router = APIRouter(prefix="/api/solutions", tags=["solutions"])


def _solution_to_manifest_subset(solution: Solution) -> dict[str, str | None]:
    return {
        "id": solution.id,
        "name": solution.name,
        "version": solution.version,
        "description": solution.description,
        "layout_type": solution.layout_type,
        "initial_message": solution.initial_message,
    }


@router.get("")
def list_solutions() -> dict[str, list[dict[str, str | None]]]:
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
