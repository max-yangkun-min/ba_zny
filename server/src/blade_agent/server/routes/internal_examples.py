"""One-time example import for the Go session list."""

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from blade_agent.host.example_sessions import ensure_user_examples_imported
from blade_agent.server import deps, service_auth
from blade_agent.server.routes._session_import_export import import_session_zip

router = APIRouter(prefix="/internal/examples", include_in_schema=False)


class ExampleImportRequest(BaseModel):
    user_id: str = Field(min_length=1)


@router.post("/ensure")
def ensure_examples(
    body: ExampleImportRequest,
    _service: None = Depends(service_auth.require_service_auth),
) -> dict[str, bool]:
    ensure_user_examples_imported(
        user_id=body.user_id,
        engine=deps.get_engine(),
        user_db=deps.get_user_db(),
        import_session_zip=import_session_zip,
    )
    return {"ok": True}
