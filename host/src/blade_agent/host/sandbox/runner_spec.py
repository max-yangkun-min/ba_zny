"""Cold sandbox inputs for the Go execution owner; this never calls Docker."""
from __future__ import annotations

from typing import Any

def runner_sandbox_service_spec(provider: Any) -> dict[str, Any]:
    from .sandbox_service_provider import SandboxServiceProvider

    if isinstance(provider, SandboxServiceProvider):
        sandbox_service = {
            "user_id": provider._sandbox_user_id,
            "image_tag": provider._image_tag,
            "sandbox_type": provider._sandbox_type,
        }
        if provider._temporary_task_id:
            sandbox_service["temporary_task_id"] = provider._temporary_task_id
        return sandbox_service

    raise RuntimeError("BA runner requires SandboxServiceProvider; Docker sandbox specs are no longer supported")



def runner_sandbox_spec(provider: Any) -> dict[str, Any]:
    sandbox_service = runner_sandbox_service_spec(provider)
    return {
        "sandbox_service": sandbox_service,
        "bg_wrapper_path": provider._background.stage_wrapper(),
    }
