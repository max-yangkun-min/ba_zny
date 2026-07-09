"""Helicone tracing provider using request header injection."""

from __future__ import annotations

from typing import Any


class HeliconeTracingProvider:
    """Provide Helicone headers without affecting the main execution path."""

    def __init__(self, api_key: str) -> None:
        self._api_key = api_key

    def on_chat_start(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        metadata: dict[str, Any],
    ) -> None:
        try:
            del session_id, chat_run_id, loop_name, metadata
        except Exception:
            pass

    def on_chat_end(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        metadata: dict[str, Any],
    ) -> None:
        try:
            del session_id, chat_run_id, loop_name, metadata
        except Exception:
            pass

    def on_llm_request(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        model: str,
        llm_request_id: str = "",
    ) -> None:
        try:
            del session_id, chat_run_id, loop_name, messages, tools, model, llm_request_id
        except Exception:
            pass

    def on_llm_response(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        response: dict[str, Any],
        duration_ms: float,
        llm_request_id: str = "",
    ) -> None:
        try:
            del session_id, chat_run_id, loop_name, response, duration_ms, llm_request_id
        except Exception:
            pass

    def on_llm_error(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        error: Exception,
        duration_ms: float,
        llm_request_id: str = "",
    ) -> None:
        try:
            del session_id, chat_run_id, loop_name, error, duration_ms, llm_request_id
        except Exception:
            pass

    def on_tool_start(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        tool_name: str,
        arguments: dict[str, Any],
        tool_call_id: str = "",
    ) -> None:
        try:
            del session_id, chat_run_id, loop_name, tool_name, arguments, tool_call_id
        except Exception:
            pass

    def on_tool_end(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        tool_name: str,
        result: str,
        is_error: bool,
        duration_ms: float,
        tool_call_id: str = "",
    ) -> None:
        try:
            del session_id, chat_run_id, loop_name, tool_name, result, is_error, duration_ms, tool_call_id
        except Exception:
            pass

    def get_extra_headers(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
    ) -> dict[str, str]:
        try:
            del loop_name
            headers = {"Helicone-Auth": f"Bearer {self._api_key}"}
            if chat_run_id:
                headers["Helicone-Session-Id"] = chat_run_id
            if session_id:
                headers["Helicone-Session-Name"] = session_id
            return headers
        except Exception:
            return {}

    def flush(self) -> None:
        try:
            pass
        except Exception:
            pass
