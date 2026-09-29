"""A small OpenAI-compatible LLM for repeatable capacity measurements."""

from __future__ import annotations

import argparse
import asyncio
import json
import time
import uuid
from dataclasses import asdict, dataclass
from typing import Any

import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse


@dataclass(frozen=True)
class Load:
    model: str
    tokens_per_second: float
    output_tokens: int
    tool_every: int
    max_rounds: int


def _tool_name(tools: Any) -> str | None:
    if not isinstance(tools, list):
        return None
    for tool in tools:
        if isinstance(tool, dict) and isinstance(tool.get("function"), dict):
            name = tool["function"].get("name")
            if name == "Bash":
                return name
    return None


def _should_call_tool(
    messages: Any, load: Load, tools: Any, tool_choice: Any = "auto"
) -> bool:
    if tool_choice == "none" or not _tool_name(tools) or not isinstance(messages, list):
        return False
    user_turns = sum(
        isinstance(item, dict) and item.get("role") == "user" for item in messages
    )
    if not user_turns or (user_turns - 1) % load.tool_every:
        return False
    last_user = max(
        index
        for index, item in enumerate(messages)
        if isinstance(item, dict) and item.get("role") == "user"
    )
    completed_tools = sum(
        isinstance(item, dict) and item.get("role") == "tool"
        for item in messages[last_user + 1 :]
    )
    return completed_tools < load.max_rounds


def create_app(load: Load) -> FastAPI:
    app = FastAPI(title="Capacity mock LLM")
    counters = {"requests": 0, "tool_calls": 0}

    @app.get("/status")
    async def status() -> dict[str, Any]:
        return {"load": asdict(load), "counters": dict(counters)}

    @app.get("/v1/models")
    async def models() -> dict[str, Any]:
        return {
            "object": "list",
            "data": [
                {"id": load.model, "object": "model", "owned_by": "capacity-mock"}
            ],
        }

    @app.post("/v1/chat/completions")
    async def completions(request: Request) -> Any:
        body = await request.json()
        if body.get("model") != load.model:
            raise HTTPException(status_code=404, detail="unknown model")
        counters["requests"] += 1
        call_tool = _should_call_tool(
            body.get("messages"),
            load,
            body.get("tools"),
            body.get("tool_choice", "auto"),
        )
        if call_tool:
            counters["tool_calls"] += 1
        created = int(time.time())
        completion_id = f"chatcmpl-{uuid.uuid4().hex}"
        tool_id = f"call_{uuid.uuid4().hex[:24]}"
        arguments = json.dumps(
            {"description": "模拟负载中的轻量命令", "command": "true"},
            ensure_ascii=False,
        )

        def chunk(
            delta: dict[str, Any], finish_reason: str | None = None
        ) -> dict[str, Any]:
            return {
                "id": completion_id,
                "object": "chat.completion.chunk",
                "created": created,
                "model": load.model,
                "choices": [
                    {"index": 0, "delta": delta, "finish_reason": finish_reason}
                ],
            }

        if body.get("stream") is False:
            message: dict[str, Any] = {
                "role": "assistant",
                "content": " load" * load.output_tokens,
            }
            if call_tool:
                message["tool_calls"] = [
                    {
                        "id": tool_id,
                        "type": "function",
                        "function": {"name": "Bash", "arguments": arguments},
                    }
                ]
            return {
                "id": completion_id,
                "object": "chat.completion",
                "created": created,
                "model": load.model,
                "choices": [
                    {
                        "index": 0,
                        "message": message,
                        "finish_reason": "tool_calls" if call_tool else "stop",
                    }
                ],
            }

        async def stream():
            yield f"data: {json.dumps(chunk({'role': 'assistant'}))}\n\n"
            for _ in range(load.output_tokens):
                await asyncio.sleep(1 / load.tokens_per_second)
                yield f"data: {json.dumps(chunk({'content': ' load'}))}\n\n"
            if call_tool:
                delta = {
                    "tool_calls": [
                        {
                            "index": 0,
                            "id": tool_id,
                            "type": "function",
                            "function": {"name": "Bash", "arguments": arguments},
                        }
                    ]
                }
                yield f"data: {json.dumps(chunk(delta), ensure_ascii=False)}\n\n"
            yield f"data: {json.dumps(chunk({}, 'tool_calls' if call_tool else 'stop'))}\n\n"
            yield "data: [DONE]\n\n"

        return StreamingResponse(stream(), media_type="text/event-stream")

    return app


def main() -> None:
    parser = argparse.ArgumentParser(
        description="OpenAI-compatible streaming mock LLM for capacity tests"
    )
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8031)
    parser.add_argument("--model", default="mock-tool-call-writer")
    parser.add_argument("--tokens-per-second", type=float, default=20.0)
    parser.add_argument("--output-tokens", type=int, default=40)
    parser.add_argument(
        "--tool-every",
        type=int,
        default=1,
        help="Call Bash on every Nth user turn, starting with the first",
    )
    parser.add_argument(
        "--max-rounds", type=int, default=20, help="Maximum Bash calls per user turn"
    )
    args = parser.parse_args()
    if (
        args.tokens_per_second <= 0
        or args.output_tokens < 1
        or args.tool_every < 1
        or args.max_rounds < 0
    ):
        parser.error(
            "rate and output tokens must be positive; tool-every >= 1; max-rounds >= 0"
        )
    load = Load(
        args.model,
        args.tokens_per_second,
        args.output_tokens,
        args.tool_every,
        args.max_rounds,
    )
    uvicorn.run(create_app(load), host=args.host, port=args.port)


if __name__ == "__main__":
    main()
