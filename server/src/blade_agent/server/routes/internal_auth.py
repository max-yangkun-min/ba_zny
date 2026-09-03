"""Private bridge endpoints used by the transitional Go server."""

from fastapi import APIRouter, Depends

from ..deps import get_current_user_id_with_query_token

router = APIRouter(prefix="/api/internal", tags=["internal"])


@router.get("/whoami", include_in_schema=False)
async def whoami(user_id: str = Depends(get_current_user_id_with_query_token)) -> dict[str, str]:
    """Return the authenticated identity without duplicating auth logic."""
    return {"user_id": user_id}
