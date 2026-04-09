from __future__ import annotations

from pydantic import BaseModel


class OAuthUserInfo(BaseModel):
    provider_user_id: str
    union_id: str | None = None
    username: str
    avatar_url: str | None = None
