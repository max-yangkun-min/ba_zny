"""Narrow JSON schemas: skipped payloads never become Python object trees."""

import json
from functools import lru_cache
from typing import Annotated, Any

from pydantic import BaseModel, Field, GetPydanticSchema, ValidationError
from pydantic_core import SchemaValidator, core_schema

# A present null differs from a present value and an absent field. The default
# applies to validation errors without constructing the rejected Python value;
# model_fields_set preserves absence. Only canonical visibility needs this bit.
_Presence = Annotated[Any, GetPydanticSchema(
    lambda _type, _handler: core_schema.with_default_schema(
        core_schema.none_schema(), default="", on_error="default",
    )
)]
_IgnoreInvalid = GetPydanticSchema(
    lambda source, handler: core_schema.with_default_schema(
        handler(source), default=None, on_error="default",
    )
)


class _Source(BaseModel):
    kind: Any = None
    key: Any = None
    scope: Any = None


class _Message(BaseModel):
    role: Any = None
    tool_call_id: Any = None


class _RunSpec(BaseModel):
    branch_tip: Any = None
    start_reason: Any = None


class _Data(BaseModel):
    contribution_name: Any = None
    action: Any = None
    order: Any = None
    update_format: Any = None
    reason: Any = None
    revision: Any = None
    baseline_revision: Any = None
    supersedes_entry_id: Any = None
    full_content: _Presence = None
    previous_mode: Any = Field(default=None, alias="from")
    to: Any = None
    status: Any = None
    summary_range: Any = None
    compaction_id: Any = None
    superseded_context_entry_ids: Any = None


class _Record(BaseModel):
    import_boundary: Any = None
    kind: Any = None
    id: Any = None
    parent_id: Any = None
    loop_name: Any = None
    target_id: Any = None
    activate_branch: Any = None
    run_id: Any = None
    branch_tip: Any = None
    entry_ids: Any = None
    source: Annotated[_Source, _IgnoreInvalid] = None
    message: Annotated[_Message, _IgnoreInvalid] = None
    run_spec: Annotated[_RunSpec, _IgnoreInvalid] = None
    data: Annotated[_Data, _IgnoreInvalid] = None


def record_metadata(line: bytes) -> dict[str, Any]:
    try:
        record = _Record.model_validate_json(line)
    except ValidationError as exc:
        if not _nesting_limit(exc):
            raise
        record = _Record.model_validate(json.loads(line))
    return record.model_dump(
        exclude_unset=True, by_alias=True, warnings=False,
    )


@lru_cache(maxsize=8)
def _continuation_validator(names: frozenset[str]) -> SchemaValidator:
    spec = core_schema.typed_dict_schema({
        name: core_schema.typed_dict_field(core_schema.any_schema(), required=False)
        for name in names
    }, total=False)
    return SchemaValidator(core_schema.typed_dict_schema({
        "run_spec": core_schema.typed_dict_field(spec, required=True),
    }))


def continuation_fields(line: bytes, names: set[str]) -> dict[str, Any]:
    try:
        return _continuation_validator(frozenset(names)).validate_json(line)["run_spec"]
    except ValidationError as exc:
        if not _nesting_limit(exc):
            raise
        return {name: value for name, value in json.loads(line)["run_spec"].items() if name in names}


def _nesting_limit(exc: ValidationError) -> bool:
    return any(
        error.get("ctx", {}).get("error", "").startswith("recursion limit exceeded")
        for error in exc.errors(include_url=False, include_input=False)
    )
