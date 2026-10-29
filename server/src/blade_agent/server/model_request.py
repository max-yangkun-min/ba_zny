"""User-scoped model credentials shared by runner and direct completions."""
from dataclasses import replace
from typing import Any
from fastapi import HTTPException
from blade_agent.host.llm.config import USER_ID_HEADER
from . import deps

def user_model_profile(profile: Any, user_id: str) -> Any:
    """Resolve auth from shared authority, never a socket worker's PAT cache."""
    if profile.model_auth_mode == "current_user":
        store = deps._api_key_store
        model_user = deps.model_user_id(user_id)
        token = store.first_active_v3_plaintext(model_user) if store is not None else None
        if not token:
            raise HTTPException(409, "当前账号没有可用访问令牌，请先在设置页面生成访问令牌")
        headers = {key: value for key, value in profile.extra_headers.items()
                   if key.lower() not in {"authorization", USER_ID_HEADER.lower()}}
        headers[USER_ID_HEADER] = model_user
        return replace(profile, api_key=token, extra_headers=headers)
    if profile.model_auth_mode == "none":
        return replace(profile, api_key="", extra_headers={key: value for key, value in profile.extra_headers.items()
                                                         if key.lower() != "authorization"})
    return profile
