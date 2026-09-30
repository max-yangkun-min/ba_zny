"""Serializable headless validators owned by the server."""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from typing import Any, Callable

Validator = Callable[[dict[str, Any], dict[str, Any]], tuple[str | None, Path | None]]


def _operations_analytics(arguments: dict[str, Any], params: dict[str, Any]) -> tuple[str | None, Path | None]:
    if not isinstance(params.get("output_dir"), str) or not isinstance(params.get("container_dir"), str):
        return "提交结果校验配置无效", None
    raw = str(arguments.get("result_path") or "").strip()
    if not raw:
        return "请提交分析结果 YAML 文件路径", None
    output = Path(params["output_dir"])
    container_dir = params["container_dir"]
    candidate = Path(raw)
    if not candidate.is_absolute():
        candidate = output / candidate
    elif raw == container_dir or raw.startswith(container_dir + "/"):
        candidate = output / raw.removeprefix(container_dir).lstrip("/")
    try:
        resolved = candidate.resolve()
        resolved.relative_to(output.resolve())
    except ValueError:
        return "分析结果路径必须位于当前工作区", None
    if not resolved.is_file():
        return f"分析结果文件不存在: {raw}", None
    return None, resolved


REGISTRY: dict[str, Validator] = {"operations_analytics": _operations_analytics}


def validate(arguments: dict[str, Any], descriptor: dict[str, Any]) -> str | None:
    return validate_with_path(arguments, descriptor)[0]


def validate_with_path(arguments: dict[str, Any], descriptor: dict[str, Any]) -> tuple[str | None, Path | None]:
    kind = descriptor.get("type")
    params = descriptor.get("params")
    if not isinstance(kind, str) or kind not in REGISTRY or not isinstance(params, dict):
        return "提交结果校验配置无效", None
    return REGISTRY[kind](arguments, params)


def _path(manager: Any, session_id: str) -> Path:
    return manager.blade_meta_dir(session_id) / "headless-validator.json"


def save(manager: Any, session_id: str, descriptor: dict[str, Any]) -> None:
    path = _path(manager, session_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as stream:
            temporary = Path(stream.name)
            json.dump(descriptor, stream, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def load(manager: Any, session_id: str) -> dict[str, Any] | None:
    path = _path(manager, session_id)
    if not path.exists():
        return None
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError("invalid headless validator descriptor")
    return value
