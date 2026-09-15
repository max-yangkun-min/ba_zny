"""Load and validate solution.yaml manifests."""

from __future__ import annotations

from collections.abc import Mapping
import json
import logging
import os
from pathlib import Path
from typing import Any

import yaml

from .model import MAX_PREFILL_SKILLS, BizRoleManifest, SolutionManifest

logger = logging.getLogger(__name__)

ALLOWED_LAYOUT_TYPES = frozenset(
    {
        "default",
        "skill-editor",
        "blade-coa",
        "chat-preview",
        "chat-only",
        "solution-app",
        "custom",
        # Legacy / internal editor layouts.
        "solution-editor",
        "solution-editor2",
    }
)
ALLOWED_INITIAL_MODES = frozenset({"planning", "executing"})


class SolutionLoadError(ValueError):
    """Raised when a solution cannot be loaded.

    ``field`` / ``value`` / ``allowed`` are filled in for field-level validation
    failures so callers can build a message that names the offending field and
    its accepted values instead of only echoing the raw text.
    """

    def __init__(
        self,
        message: str,
        *,
        field: str | None = None,
        value: object = None,
        allowed: tuple[str, ...] | None = None,
    ) -> None:
        super().__init__(message)
        self.field = field
        self.value = value
        self.allowed = allowed


def load_manifest(solution_dir: Path) -> SolutionManifest:
    manifest_path = solution_dir / "solution.yaml"
    if not manifest_path.is_file():
        raise SolutionLoadError(
            f"solution directory {solution_dir} is missing required file(s): solution.yaml"
        )

    try:
        raw = yaml.safe_load(manifest_path.read_text(encoding="utf-8"))
    except yaml.YAMLError as exc:
        raise SolutionLoadError(f"failed to parse {manifest_path}: {exc}") from exc

    if not isinstance(raw, Mapping):
        raise SolutionLoadError(f"{manifest_path} must contain a mapping")
    if "system_prompt" in raw:
        raise SolutionLoadError(
            f"{manifest_path} must not inline system_prompt; use AGENTS.md.j2"
        )
    if "path" in raw:
        raise SolutionLoadError(f"{manifest_path} must not use path; role directories are convention-based")

    ui_config = _load_ui_config(solution_dir)
    return _parse_manifest(raw, manifest_path, ui_config=ui_config)


def _load_ui_config(solution_dir: Path) -> dict[str, Any] | None:
    ui_json_path = solution_dir / "ui.json"
    if not ui_json_path.is_file():
        return None
    # 读不到文件是环境问题,不是方案包写错了。和上面读 solution.yaml 一样让 OSError 原样
    # 抛出去,调用方才能把它当成服务端故障而不是内容错误。
    source = ui_json_path.read_text(encoding="utf-8")
    try:
        data = json.loads(source)
    except json.JSONDecodeError as exc:
        raise SolutionLoadError(f"failed to parse {ui_json_path}: {exc}") from exc
    if not isinstance(data, dict):
        raise SolutionLoadError(f"{ui_json_path} must contain a JSON object")
    if "branding" not in data:
        raise SolutionLoadError(f"{ui_json_path} missing required field: branding")
    return data


def _parse_manifest(
    raw: Mapping[str, Any],
    manifest_path: Path,
    *,
    ui_config: dict[str, Any] | None = None,
) -> SolutionManifest:
    required = ("id", "name", "version", "layout_type")
    missing = [key for key in required if not _non_empty_str(raw.get(key))]
    if missing:
        raise SolutionLoadError(
            f"{manifest_path} missing required field(s): {', '.join(missing)}",
            field=", ".join(missing),
        )

    manifest_version = _manifest_version(raw.get("manifest_version"), manifest_path)
    layout_type = str(raw["layout_type"]).strip()
    if layout_type not in ALLOWED_LAYOUT_TYPES:
        raise SolutionLoadError(
            f"{manifest_path} has unsupported layout_type={layout_type!r}; "
            f"expected one of {sorted(ALLOWED_LAYOUT_TYPES)}",
            field="layout_type",
            value=layout_type,
            allowed=tuple(sorted(ALLOWED_LAYOUT_TYPES)),
        )

    if ui_config is not None and layout_type != "solution-app":
        logger.warning(
            "%s has ui.json but layout_type=%r (expected 'solution-app')",
            manifest_path,
            layout_type,
        )

    initial_mode = _optional_str(raw.get("initial_mode"), "initial_mode", manifest_path)
    if initial_mode is not None and initial_mode not in ALLOWED_INITIAL_MODES:
        raise SolutionLoadError(
            f"{manifest_path} has unsupported initial_mode={initial_mode!r}; "
            f"expected one of {sorted(ALLOWED_INITIAL_MODES)}",
            field="initial_mode",
            value=initial_mode,
            allowed=tuple(sorted(ALLOWED_INITIAL_MODES)),
        )

    imported_skills = _string_tuple(raw.get("imported_skills"), "imported_skills", manifest_path)
    skill_tools_enabled = _optional_bool(
        raw.get("skill_tools_enabled"),
        "skill_tools_enabled",
        manifest_path,
        default=True,
    )
    discoverable = _optional_bool(
        raw.get("discoverable"),
        "discoverable",
        manifest_path,
        default=True,
    )
    roles = _parse_roles(raw.get("roles"), manifest_path)
    if not roles:
        raise SolutionLoadError(f"{manifest_path} field roles is required for manifest_version 3")
    data = _optional_mapping(raw.get("data"), "data", manifest_path)
    preview = _optional_preview(raw.get("preview"), manifest_path)
    return SolutionManifest(
        id=str(raw["id"]).strip(),
        name=str(raw["name"]).strip(),
        version=str(raw["version"]).strip(),
        layout_type=layout_type,
        manifest_version=manifest_version,
        description=_optional_str(raw.get("description"), "description", manifest_path) or "",
        initial_mode=initial_mode,
        initial_message=_optional_str(raw.get("initial_message"), "initial_message", manifest_path),
        preview=preview,
        imported_skills=imported_skills,
        skill_tools_enabled=skill_tools_enabled,
        discoverable=discoverable,
        roles=roles,
        data=_expand_env(data) if data is not None else None,
        ui_config=ui_config,
    )


def _manifest_version(value: object, manifest_path: Path) -> int:
    if not isinstance(value, int) or isinstance(value, bool):
        raise SolutionLoadError(f"{manifest_path} field manifest_version must be an integer")
    if value != 3:
        raise SolutionLoadError(
            f"{manifest_path} has unsupported manifest_version={value!r}; expected 3"
        )
    return value


def _parse_roles(
    value: object,
    manifest_path: Path,
) -> tuple[BizRoleManifest, ...]:
    if value is None:
        return ()
    if not isinstance(value, list):
        raise SolutionLoadError(f"{manifest_path} field roles must be a list")
    return _parse_v3_role_refs(value, manifest_path)


def load_role_manifest(role_dir: Path) -> BizRoleManifest:
    manifest_path = role_dir / "role.yaml"
    if not manifest_path.is_file():
        raise SolutionLoadError(f"role directory {role_dir} is missing required file: role.yaml")
    try:
        raw = yaml.safe_load(manifest_path.read_text(encoding="utf-8"))
    except yaml.YAMLError as exc:
        raise SolutionLoadError(f"failed to parse {manifest_path}: {exc}") from exc
    if not isinstance(raw, Mapping):
        raise SolutionLoadError(f"{manifest_path} must contain a mapping")
    return _parse_role_manifest(raw, manifest_path)


def _parse_v3_role_refs(
    value: list[object],
    manifest_path: Path,
) -> tuple[BizRoleManifest, ...]:
    roles: list[BizRoleManifest] = []
    seen: set[str] = set()
    for index, item in enumerate(value):
        if not isinstance(item, str) or not item.strip():
            raise SolutionLoadError(
                f"{manifest_path} roles[{index}] must be a role id string for manifest_version 3"
            )
        role_id = item.strip()
        if role_id in seen:
            raise SolutionLoadError(f"{manifest_path} has duplicate role id {role_id!r}")
        seen.add(role_id)
        roles.append(BizRoleManifest(id=role_id, name="", private_skills_enabled=False))
    return tuple(roles)


def _parse_role_manifest(raw: Mapping[str, Any], manifest_path: Path) -> BizRoleManifest:
    missing = [key for key in ("id", "name", "version") if not _non_empty_str(raw.get(key))]
    if missing:
        raise SolutionLoadError(
            f"{manifest_path} missing required field(s): {', '.join(missing)}"
        )
    if "skills" in raw:
        raise SolutionLoadError(f"{manifest_path} must use local_skills, not skills")
    layout_type = _optional_str(raw.get("layout_type"), "layout_type", manifest_path)
    if layout_type is not None and layout_type not in ALLOWED_LAYOUT_TYPES:
        raise SolutionLoadError(
            f"{manifest_path} has unsupported layout_type={layout_type!r}; "
            f"expected one of {sorted(ALLOWED_LAYOUT_TYPES)}",
            field="layout_type",
            value=layout_type,
            allowed=tuple(sorted(ALLOWED_LAYOUT_TYPES)),
        )
    initial_mode = _optional_str(raw.get("initial_mode"), "initial_mode", manifest_path)
    if initial_mode is not None and initial_mode not in ALLOWED_INITIAL_MODES:
        raise SolutionLoadError(
            f"{manifest_path} has unsupported initial_mode={initial_mode!r}; "
            f"expected one of {sorted(ALLOWED_INITIAL_MODES)}",
            field="initial_mode",
            value=initial_mode,
            allowed=tuple(sorted(ALLOWED_INITIAL_MODES)),
        )
    return BizRoleManifest(
        id=str(raw["id"]).strip(),
        name=str(raw["name"]).strip(),
        version=str(raw["version"]).strip(),
        description=_optional_str(raw.get("description"), "description", manifest_path) or "",
        layout_type=layout_type,
        initial_mode=initial_mode,
        initial_message=_optional_str(raw.get("initial_message"), "initial_message", manifest_path),
        preview=_optional_preview(raw.get("preview"), manifest_path),
        local_skills=_string_tuple(raw.get("local_skills"), "local_skills", manifest_path),
        imported_skills=_string_tuple(raw.get("imported_skills"), "imported_skills", manifest_path),
        prefill_skills=_unique_string_tuple(
            raw.get("prefill_skills"), "prefill_skills", manifest_path
        ),
        private_skills_enabled=False,
    )


def _non_empty_str(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _optional_str(value: object, field: str, manifest_path: Path) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise SolutionLoadError(f"{manifest_path} field {field} must be a string")
    text = value.strip()
    return text or None


def _string_tuple(value: object, field: str, manifest_path: Path) -> tuple[str, ...]:
    if value is None:
        return ()
    if not isinstance(value, list):
        raise SolutionLoadError(f"{manifest_path} field {field} must be a list of strings")
    result: list[str] = []
    for item in value:
        if not isinstance(item, str) or not item.strip():
            raise SolutionLoadError(f"{manifest_path} field {field} must be a list of strings")
        result.append(item.strip())
    return tuple(result)


def _unique_string_tuple(value: object, field: str, manifest_path: Path) -> tuple[str, ...]:
    result = tuple(dict.fromkeys(_string_tuple(value, field, manifest_path)))
    if len(result) > MAX_PREFILL_SKILLS:
        raise SolutionLoadError(
            f"{manifest_path} field {field} supports at most {MAX_PREFILL_SKILLS} skills"
        )
    return result


def _optional_mapping(value: object, field: str, manifest_path: Path) -> dict[str, Any] | None:
    if value is None:
        return None
    if not isinstance(value, Mapping):
        raise SolutionLoadError(f"{manifest_path} field {field} must be a mapping")
    return dict(value)


def _optional_preview(value: object, manifest_path: Path) -> dict[str, str] | None:
    if value is None:
        return None
    if not isinstance(value, Mapping):
        raise SolutionLoadError(f"{manifest_path} field preview must be a mapping")
    url = _optional_str(value.get("url"), "preview.url", manifest_path)
    if url is None:
        raise SolutionLoadError(f"{manifest_path} field preview.url is required")
    preview: dict[str, str] = {"url": os.path.expandvars(url)}
    title = _optional_str(value.get("title"), "preview.title", manifest_path)
    if title is not None:
        preview["title"] = os.path.expandvars(title)
    return preview


def _optional_bool(value: object, field: str, manifest_path: Path, *, default: bool) -> bool:
    if value is None:
        return default
    if not isinstance(value, bool):
        raise SolutionLoadError(f"{manifest_path} field {field} must be a boolean")
    return value


def _expand_env(value: Any) -> Any:
    if isinstance(value, str):
        return os.path.expandvars(value)
    if isinstance(value, list):
        return [_expand_env(item) for item in value]
    if isinstance(value, dict):
        return {str(key): _expand_env(item) for key, item in value.items()}
    return value
