"""Studio prod_solution routes."""

from __future__ import annotations

import json
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_prod_solution_store
from blade_agent.server.prod_solution_store import DagDocument, ProdSolutionStore

router = APIRouter(prefix="/api/prod_solution", tags=["prod-solution"])


class CreateProdSolutionRequest(BaseModel):
    name: str = Field(min_length=1)
    description: str | None = None
    session_id: str | None = None
    ai_assist: bool = False


class UpdateProdSolutionRequest(BaseModel):
    name: str | None = None
    description: str | None = None
    status: str | None = None


class DagPayload(BaseModel):
    steps: list[dict[str, Any]]
    viewport: dict[str, Any] | None = None


class SaveDagRequest(BaseModel):
    base_version: int = Field(ge=1)
    dag: DagPayload
    message: str | None = None


class ValidateDagRequest(BaseModel):
    dag: DagPayload


class PublishDagRequest(BaseModel):
    dag: DagPayload | None = None
    version: int | None = Field(default=None, ge=1)
    message: str | None = None


class RollbackDagRequest(BaseModel):
    from_version: int = Field(ge=1)
    message: str | None = None


@router.get("")
def list_prod_solutions(
    store: ProdSolutionStore = Depends(get_prod_solution_store),
) -> dict[str, list[dict[str, Any]]]:
    return {"items": store.list_prod_solutions()}


@router.post("")
def create_prod_solution(
    body: CreateProdSolutionRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
    store: ProdSolutionStore = Depends(get_prod_solution_store),
) -> dict[str, Any]:
    return store.create_prod_solution(
        name=body.name, description=body.description, user_id=auth.user_id,
        session_id=body.session_id, ai_assist=body.ai_assist,
    )


@router.get("/{prod_solution_id}")
def get_prod_solution(
    prod_solution_id: str,
    store: ProdSolutionStore = Depends(get_prod_solution_store),
) -> dict[str, Any]:
    try:
        return store.get_prod_solution(prod_solution_id)
    except KeyError as exc:
        raise HTTPException(404, f"prod_solution not found: {prod_solution_id}") from exc


@router.patch("/{prod_solution_id}")
def patch_prod_solution(
    prod_solution_id: str,
    body: UpdateProdSolutionRequest,
    store: ProdSolutionStore = Depends(get_prod_solution_store),
) -> dict[str, Any]:
    try:
        return store.update_prod_solution(
            prod_solution_id,
            name=body.name,
            description=body.description,
            status=body.status,
        )
    except KeyError as exc:
        raise HTTPException(404, f"prod_solution not found: {prod_solution_id}") from exc


class UpdateSessionRequest(BaseModel):
    session_id: str = Field(min_length=1)


@router.put("/{prod_solution_id}/session")
def update_session(
    prod_solution_id: str,
    body: UpdateSessionRequest,
    store: ProdSolutionStore = Depends(get_prod_solution_store),
) -> dict[str, bool]:
    try:
        store.update_session_id(prod_solution_id, body.session_id)
        return {"ok": True}
    except KeyError as exc:
        raise HTTPException(404, f"prod_solution not found: {prod_solution_id}") from exc


@router.delete("/{prod_solution_id}")
def delete_prod_solution(
    prod_solution_id: str,
    store: ProdSolutionStore = Depends(get_prod_solution_store),
) -> dict[str, bool]:
    try:
        store.delete_prod_solution(prod_solution_id)
        return {"ok": True}
    except KeyError as exc:
        raise HTTPException(404, f"prod_solution not found: {prod_solution_id}") from exc


@router.get("/dag/{prod_solution_id}")
def get_current_dag(
    prod_solution_id: str,
    store: ProdSolutionStore = Depends(get_prod_solution_store),
) -> dict[str, Any]:
    try:
        return store.get_current_dag(prod_solution_id)
    except KeyError as exc:
        raise HTTPException(404, f"prod_solution not found: {prod_solution_id}") from exc


@router.put("/dag/{prod_solution_id}")
def save_dag(
    prod_solution_id: str,
    body: SaveDagRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
    store: ProdSolutionStore = Depends(get_prod_solution_store),
) -> dict[str, Any]:
    document = DagDocument(steps=body.dag.steps, viewport=body.dag.viewport)
    try:
        return store.save_dag(
            prod_solution_id,
            base_version=body.base_version,
            document=document,
            message=body.message,
            user_id=auth.user_id,
        )
    except KeyError as exc:
        raise HTTPException(404, f"prod_solution not found: {prod_solution_id}") from exc
    except ValueError as exc:
        if str(exc) == "version_conflict":
            raise HTTPException(409, "dag version conflict") from exc
        try:
            detail = json.loads(str(exc))
        except json.JSONDecodeError:
            detail = str(exc)
        raise HTTPException(422, detail) from exc


@router.post("/dag/{prod_solution_id}/validate")
def validate_dag(
    prod_solution_id: str,
    body: ValidateDagRequest,
    store: ProdSolutionStore = Depends(get_prod_solution_store),
) -> dict[str, Any]:
    try:
        store.get_prod_solution(prod_solution_id)
    except KeyError as exc:
        raise HTTPException(404, f"prod_solution not found: {prod_solution_id}") from exc
    return store.validate_dag(DagDocument(steps=body.dag.steps, viewport=body.dag.viewport))


@router.post("/dag/{prod_solution_id}/publish")
def publish_dag(
    prod_solution_id: str,
    body: PublishDagRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
    store: ProdSolutionStore = Depends(get_prod_solution_store),
) -> dict[str, Any]:
    document = DagDocument(steps=body.dag.steps, viewport=body.dag.viewport) if body.dag else None
    try:
        return store.publish_dag(
            prod_solution_id,
            document=document,
            version=body.version,
            message=body.message,
            user_id=auth.user_id,
        )
    except KeyError as exc:
        raise HTTPException(404, f"prod_solution or version not found: {exc}") from exc


@router.get("/dag/{prod_solution_id}/versions")
def list_versions(
    prod_solution_id: str,
    store: ProdSolutionStore = Depends(get_prod_solution_store),
) -> dict[str, list[dict[str, Any]]]:
    try:
        return {"items": store.list_versions(prod_solution_id)}
    except KeyError as exc:
        raise HTTPException(404, f"prod_solution not found: {prod_solution_id}") from exc


@router.get("/dag/{prod_solution_id}/versions/{version}")
def get_version(
    prod_solution_id: str,
    version: int,
    store: ProdSolutionStore = Depends(get_prod_solution_store),
) -> dict[str, Any]:
    try:
        return store.get_dag_version(prod_solution_id, version)
    except KeyError as exc:
        raise HTTPException(404, f"prod_solution or version not found: {exc}") from exc


@router.delete("/dag/{prod_solution_id}/versions/{version}")
def delete_version(
    prod_solution_id: str,
    version: int,
    store: ProdSolutionStore = Depends(get_prod_solution_store),
) -> dict[str, bool]:
    try:
        store.delete_dag_version(prod_solution_id, version)
        return {"ok": True}
    except KeyError as exc:
        raise HTTPException(404, f"version not found: {exc}") from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/dag/{prod_solution_id}/rollback")
def rollback_dag(
    prod_solution_id: str,
    body: RollbackDagRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
    store: ProdSolutionStore = Depends(get_prod_solution_store),
) -> dict[str, Any]:
    try:
        return store.rollback(
            prod_solution_id,
            from_version=body.from_version,
            message=body.message,
            user_id=auth.user_id,
        )
    except KeyError as exc:
        raise HTTPException(404, f"prod_solution or version not found: {exc}") from exc
