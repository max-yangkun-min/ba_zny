"""Authenticated, stateless OpenAI Chat Completions forwarding."""
from __future__ import annotations

import asyncio
from typing import Any, Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException
from openai import APIConnectionError, APIStatusError, AsyncOpenAI
from openai.types.chat import ChatCompletion
from pydantic import BaseModel, ConfigDict, Field

from blade_agent.host.llm.config import get_ssl_verify
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.model_request import resolve_user_model_profile

router = APIRouter(prefix="/api/llm", tags=["llm"])


class ChatCompletionRequest(BaseModel):
    model_config = ConfigDict(extra="allow")
    model: str = Field(min_length=1)
    messages: list[dict[str, Any]] = Field(min_length=1)
    stream: Literal[False] = False
    tools: list[dict[str, Any]] | None = None
    tool_choice: str | dict[str, Any] | None = None


def resolve_profile(model: str, user_id: str):
    try:
        selected = deps.validate_model_selection(model, user_id)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    return resolve_user_model_profile(deps.get_engine(), selected, user_id, proxy=True)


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
    headers = {k: v for k, v in profile.extra_headers.items() if k.lower() != "authorization"}
    if profile.api_key:
        headers["Authorization"] = f"Bearer {profile.api_key}"
    internal = profile.model_auth_mode == "internal_proxy"
    async with httpx.AsyncClient(
        trust_env=not internal,
        verify=True if internal else get_ssl_verify(),
        timeout=httpx.Timeout(profile.request_timeout_seconds, connect=10), follow_redirects=False,
    ) as transport:
        async with AsyncOpenAI(api_key=profile.api_key or "EMPTY", base_url=profile.api_base, http_client=transport, max_retries=0) as client:
            # Override the SDK placeholder too, so auth=none sends no credential.
            async def authenticate(request: httpx.Request) -> None:
                request.headers.pop("authorization", None)
                request.headers.update(headers)
            transport.event_hooks["request"] = [authenticate]
            try:
                return await client.post("/chat/completions", cast_to=ChatCompletion, body=payload)
            except APIStatusError as error:
                raise HTTPException(502, f"模型服务返回错误（HTTP {error.status_code}）") from error
            except APIConnectionError as error:
                raise HTTPException(502, "无法连接模型服务") from error
