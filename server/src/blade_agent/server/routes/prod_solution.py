"""Studio prod_solution routes."""

from __future__ import annotations

import json
import shutil
import subprocess
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_prod_solution_store
from blade_agent.server.prod_solution_store import DagDocument, ProdSolutionStore

router = APIRouter(prefix="/api/prod_solution", tags=["prod-solution"])


def _run_multica_json(args: list[str]) -> Any:
    if shutil.which("multica") is None:
        raise HTTPException(500, "multica CLI 不可用，请先安装并确保在 PATH 中")
    proc = subprocess.run(
        ["multica", *args],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    stdout = (proc.stdout or "").strip()
    stderr = (proc.stderr or "").strip()
    if proc.returncode != 0:
        detail = stderr or stdout or f"multica 命令执行失败 (exit={proc.returncode})"
        if "workspace_id" in detail or "server_url" in detail:
            detail = f"{detail}；请先执行 multica setup 或 multica login"
        raise HTTPException(422, detail)
    if not stdout:
        return {}
    try:
        return json.loads(stdout)
    except json.JSONDecodeError as exc:
        raise HTTPException(502, f"multica 输出不是合法 JSON: {stdout[:400]}") from exc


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


class CreateProdAgentRequest(BaseModel):
    name: str = Field(min_length=1)
    runtime_id: str = Field(min_length=1)
    instructions: str | None = None
    visibility: str | None = "workspace"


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


@router.get("/agents/runtimes")
def list_multica_runtimes() -> dict[str, Any]:
    payload = _run_multica_json(["runtime", "list", "--output", "json"])
    items = payload if isinstance(payload, list) else payload.get("items", payload)
    if not isinstance(items, list):
        items = []
    return {"items": items}


@router.post("/agents")
def create_multica_agent(body: CreateProdAgentRequest) -> dict[str, Any]:
    args = [
        "agent",
        "create",
        "--name",
        body.name,
        "--runtime-id",
        body.runtime_id,
        "--visibility",
        (body.visibility or "workspace"),
        "--output",
        "json",
    ]
    if body.instructions and body.instructions.strip():
        args.extend(["--instructions", body.instructions.strip()])
    payload = _run_multica_json(args)
    return payload if isinstance(payload, dict) else {"data": payload}


@router.get("/agents")
def list_multica_agents(include_archived: bool = False) -> dict[str, Any]:
    args = ["agent", "list", "--output", "json"]
    if include_archived:
        args.append("--include-archived")
    payload = _run_multica_json(args)
    items = payload if isinstance(payload, list) else payload.get("items", payload)
    if not isinstance(items, list):
        items = []
    return {"items": items}


@router.get("/agents/{agent_id}")
def get_multica_agent(agent_id: str) -> dict[str, Any]:
    payload = _run_multica_json(["agent", "get", agent_id, "--output", "json"])
    return payload if isinstance(payload, dict) else {"data": payload}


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


class UpdateAgentBindingRequest(BaseModel):
    prod_agent_id: str = Field(min_length=1)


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


@router.get("/{prod_solution_id}/agent-binding")
def get_agent_binding(
    prod_solution_id: str,
    store: ProdSolutionStore = Depends(get_prod_solution_store),
) -> dict[str, Any]:
    try:
        bindings = store.list_agent_bindings(prod_solution_id)
    except KeyError as exc:
        raise HTTPException(404, f"prod_solution not found: {prod_solution_id}") from exc
    return {"items": bindings}


@router.put("/{prod_solution_id}/agent-binding")
def update_agent_binding(
    prod_solution_id: str,
    body: UpdateAgentBindingRequest,
    store: ProdSolutionStore = Depends(get_prod_solution_store),
) -> dict[str, Any]:
    try:
        item = store.add_agent_binding(prod_solution_id, body.prod_agent_id)
        return {"item": item}
    except KeyError as exc:
        detail = str(exc)
        if "prod_agent not found" in detail:
            raise HTTPException(404, detail) from exc
        raise HTTPException(404, f"prod_solution not found: {prod_solution_id}") from exc


@router.delete("/{prod_solution_id}/agent-binding")
def delete_agent_binding(
    prod_solution_id: str,
    prod_agent_id: str,
    store: ProdSolutionStore = Depends(get_prod_solution_store),
) -> dict[str, bool]:
    try:
        store.remove_agent_binding(prod_solution_id, prod_agent_id)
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
