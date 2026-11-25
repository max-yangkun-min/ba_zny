"""Authenticated, stateless OpenAI Chat Completions forwarding."""
from __future__ import annotations

import asyncio
from typing import Any, Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException
from openai import APIConnectionError, APIStatusError, APITimeoutError, AsyncOpenAI
from openai.types.chat import ChatCompletion
from pydantic import BaseModel, ConfigDict, Field

from blade_agent.host.llm.config import get_ssl_verify
from blade_agent.host.llm.errors import safe_http_error_message
from blade_agent.host.llm.personal_transport import async_transport, endpoint
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.model_request import resolve_user_model_profile

router = APIRouter(prefix="/api/llm", tags=["llm"])


class ChatCompletionRequest(BaseModel):
    model_config = ConfigDict(extra="allow")
    model: str | None = Field(default=None, min_length=1)
    messages: list[dict[str, Any]] = Field(min_length=1)
    stream: Literal[False] = False
    tools: list[dict[str, Any]] | None = None
    tool_choice: str | dict[str, Any] | None = None


def resolve_profile(model: str | None, user_id: str):
    engine = deps.get_engine()
    if model is None:
        selected = engine.resolve_default_model(user_id)
        if not selected:
            raise HTTPException(422, "当前没有可用模型，请先配置模型")
        return resolve_user_model_profile(engine, selected, user_id)
    try:
        selected = deps.validate_model_selection(model, user_id)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    return resolve_user_model_profile(engine, selected, user_id)


@router.post("/chat/completions", response_model=ChatCompletion)
async def create_chat_completion(
    body: ChatCompletionRequest,
    auth: AuthenticatedUser = Depends(deps.get_current_auth),
) -> ChatCompletion:
    # Catalog discovery and credential storage use synchronous IO.
    profile = await asyncio.to_thread(resolve_profile, body.model, auth.user_id)
    if not profile.api_base:
        raise HTTPException(503, "模型服务地址未配置")
    payload = {**profile.extra_body, **body.model_dump(exclude_none=True), "model": profile.model, "stream": False}
    headers = dict(profile.extra_headers)
    if profile.api_key:
        headers = {k: v for k, v in headers.items() if k.lower() != "authorization"}
        headers["Authorization"] = f"Bearer {profile.api_key}"
    personal = profile.model_auth_mode == "personal_key"
    verify = get_ssl_verify() and profile.verify_ssl
    try:
        guarded = async_transport(profile.api_base, profile.proxy_url, verify) if personal else None
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    async with httpx.AsyncClient(
        trust_env=not personal,
        verify=verify,
        transport=guarded,
        timeout=httpx.Timeout(profile.request_timeout_seconds, connect=10), follow_redirects=False,
    ) as transport:
        async with AsyncOpenAI(api_key=profile.api_key or "EMPTY", base_url=profile.api_base, http_client=transport, max_retries=0) as client:
            # Override the SDK placeholder too, so auth=none sends no credential.
            async def authenticate(request: httpx.Request) -> None:
                request.headers.pop("authorization", None)
                request.headers.update(headers)
            transport.event_hooks["request"] = [authenticate]
            try:
                target = str(endpoint(profile.api_base, "/chat/completions")) if personal else "/chat/completions"
                return await client.post(target, cast_to=ChatCompletion, body=payload)
            except APIStatusError as error:
                status = error.status_code
                downstream_status = status if status in {400, 401, 402, 403, 404, 413, 422, 429, 503} else 502
                raise HTTPException(
                    downstream_status,
                    safe_http_error_message(
                        status, error.response.text or error.body,
                        auth_mode=profile.model_auth_mode, model=profile.model,
                    ),
                ) from error
            except APITimeoutError as error:
                raise HTTPException(504, "模型服务请求超时") from error
            except APIConnectionError as error:
                raise HTTPException(502, "无法连接模型服务") from error
