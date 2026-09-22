"""Dataclass response models for Blade Agent REST APIs."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


def _copy_raw(data: dict[str, Any]) -> dict[str, Any]:
    return dict(data)


def _str_field(data: dict[str, Any], key: str, default: str = "") -> str:
    value = data.get(key, default)
    return value if isinstance(value, str) else default


def _optional_str(data: dict[str, Any], key: str) -> str | None:
    value = data.get(key)
    return value if isinstance(value, str) else None


@dataclass(frozen=True)
class Session:
    id: str
    intent: str
    template_id: str | None
    created_at: str
    raw: dict[str, Any]

    @property
    def workspace_path(self) -> str | None:
        return _optional_str(self.raw, "workspace_path")

    @property
    def chat_group_id(self) -> str | None:
        return _optional_str(self.raw, "chat_group_id")

    @classmethod
    def from_payload(cls, data: dict[str, Any]) -> Session:
        session_id = data.get("id", data.get("session_id", ""))
        return cls(
            id=session_id if isinstance(session_id, str) else "",
            intent=_str_field(data, "intent"),
            template_id=_optional_str(data, "template_id"),
            created_at=_str_field(data, "created_at"),
            raw=_copy_raw(data),
        )


@dataclass(frozen=True)
class SessionPage:
    items: list[Session]
    total: int
    limit: int
    offset: int
    raw: dict[str, Any]

    @classmethod
    def from_payload(cls, data: dict[str, Any]) -> SessionPage:
        raw_items = data.get("items", [])
        items = [
            Session.from_payload(item)
            for item in raw_items
            if isinstance(item, dict)
        ]
        return cls(
            items=items,
            total=_int_field(data, "total", len(items)),
            limit=_int_field(data, "limit", len(items)),
            offset=_int_field(data, "offset", 0),
            raw=_copy_raw(data),
        )


@dataclass(frozen=True)
class SessionHistory:
    nodes: list[dict[str, Any]]
    raw: dict[str, Any]

    @classmethod
    def from_payload(cls, data: dict[str, Any]) -> SessionHistory:
        raw_nodes = data.get("nodes", [])
        nodes = [dict(item) for item in raw_nodes if isinstance(item, dict)]
        return cls(nodes=nodes, raw=_copy_raw(data))


@dataclass(frozen=True)
class DirEntry:
    name: str
    path: str
    is_dir: bool
    created_at: float | int | None
    tags: list[str]
    raw: dict[str, Any]

    @classmethod
    def from_payload(cls, data: dict[str, Any]) -> DirEntry:
        raw_tags = data.get("tags", [])
        return cls(
            name=_str_field(data, "name"),
            path=_str_field(data, "path"),
            is_dir=bool(data.get("is_dir", False)),
            created_at=_number_or_none(data.get("created_at")),
            tags=[tag for tag in raw_tags if isinstance(tag, str)] if isinstance(raw_tags, list) else [],
            raw=_copy_raw(data),
        )


@dataclass(frozen=True)
class UploadResult:
    uploaded: list[str]
    failed: list[str]
    raw: dict[str, Any]

    @classmethod
    def from_payload(cls, data: dict[str, Any]) -> UploadResult:
        uploaded = data.get("uploaded", [])
        failed = data.get("failed", [])
        return cls(
            uploaded=[item for item in uploaded if isinstance(item, str)]
            if isinstance(uploaded, list)
            else [],
            failed=[item for item in failed if isinstance(item, str)]
            if isinstance(failed, list)
            else [],
            raw=_copy_raw(data),
        )


@dataclass(frozen=True)
class SessionSkillFile:
    path: str
    content: str
    encoding: str = "utf-8"
    executable: bool = False


@dataclass(frozen=True)
class SessionSkillUploadResult:
    name: str
    skill_dir: str
    file_count: int
    overwritten: bool
    raw: dict[str, Any]

    @classmethod
    def from_payload(cls, data: dict[str, Any]) -> SessionSkillUploadResult:
        return cls(
            name=_str_field(data, "name"),
            skill_dir=_str_field(data, "skill_dir"),
            file_count=_int_field(data, "file_count", 0),
            overwritten=bool(data.get("overwritten", False)),
            raw=_copy_raw(data),
        )


@dataclass(frozen=True)
class Checkpoints:
    items: list[dict[str, Any]]
    leaf_id: str | None
    raw: dict[str, Any]

    @classmethod
    def from_payload(cls, data: dict[str, Any] | list[Any]) -> Checkpoints:
        if isinstance(data, list):
            items = [dict(item) for item in data if isinstance(item, dict)]
            return cls(items=items, leaf_id=None, raw={"items": items})
        # server 端 engine.list_checkpoints() 返回 {"nodes": [...], "leaf_id": ...}；
        # 兜底兼容 items / checkpoints 这两个早期/其它路径可能用到的字段名。
        raw_items = data.get("nodes")
        if not isinstance(raw_items, list):
            raw_items = data.get("items", data.get("checkpoints", []))
        items = (
            [dict(item) for item in raw_items if isinstance(item, dict)]
            if isinstance(raw_items, list)
            else []
        )
        leaf_id = data.get("leaf_id")
        return cls(
            items=items,
            leaf_id=leaf_id if isinstance(leaf_id, str) else None,
            raw=_copy_raw(data),
        )


def _int_field(data: dict[str, Any], key: str, default: int) -> int:
    value = data.get(key)
    return value if isinstance(value, int) else default


def _number_or_none(value: Any) -> float | int | None:
    if isinstance(value, bool):
        return None
    return value if isinstance(value, int | float) else None


@dataclass(frozen=True)
class ModelOption:
    id: str
    label: str
    raw: dict[str, Any]

    @classmethod
    def from_payload(cls, data: dict[str, Any]) -> ModelOption:
        return cls(
            id=_str_field(data, "id"),
            label=_str_field(data, "label"),
            raw=_copy_raw(data),
        )


@dataclass(frozen=True)
class ModelCatalog:
    """当前用户可选的模型，以及平台默认模型服务地址。

    ``base_url`` 是 OpenAI 兼容的网关地址，自建应用带用户的 PAT 就能直接调它。
    老版本 Server 不返回这个字段，此时为空串——别按端口去猜，各部署不一样。
    """

    default: str
    models: list[ModelOption]
    base_url: str
    raw: dict[str, Any]

    @classmethod
    def from_payload(cls, data: dict[str, Any]) -> ModelCatalog:
        raw_models = data.get("models")
        models = (
            [ModelOption.from_payload(item) for item in raw_models if isinstance(item, dict)]
            if isinstance(raw_models, list)
            else []
        )
        return cls(
            default=_str_field(data, "default"),
            models=models,
            base_url=_str_field(data, "baseUrl"),
            raw=_copy_raw(data),
        )
