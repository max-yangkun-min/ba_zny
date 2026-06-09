"""Helpers for reading skill metadata and resource manifests."""

from __future__ import annotations

import hashlib
import json
import logging
import re
import shutil
from pathlib import Path
from typing import TYPE_CHECKING, Any

import httpx
import yaml

from .loader import find_tools_py, langchain_tool_parameters_schema, load_langchain_tools
from .registry_url import normalized_registry_url, registry_enabled

if TYPE_CHECKING:
    from .registry import SkillRegistry

logger = logging.getLogger(__name__)
SKILL_ID_FILENAME = ".skill_id"
_DISK_SEP = "____"

# ---------------------------------------------------------------------------
# Filename helpers
# ---------------------------------------------------------------------------


def _sanitize_filename(name: str) -> str:
    """Make a resource name safe for use as a filename component."""
    return re.sub(r"[/\\]+", "-", name).strip().replace(" ", "-")


def _resolve_file_prefix(subtype: str) -> str:
    """Map handler subtype to the prefix used in resource filenames."""
    if subtype == "http":
        return "openapi"
    return subtype


def _resource_type_label(data: dict[str, Any]) -> str:
    """Build a human-readable label for a resource (used in README)."""
    subtype = data.get("_subtype", "") or data.get("subtype", "")
    driver = data.get("_driver", "") or data.get("driver", "")
    res_type = data.get("_type", "") or data.get("type", "")

    if driver:
        return f"{driver.upper()} {_TYPE_DISPLAY.get(res_type, res_type)}"
    if subtype == "http":
        return "HTTP 接口"
    if subtype:
        return f"{subtype} {_TYPE_DISPLAY.get(res_type, res_type)}"
    return _TYPE_DISPLAY.get(res_type, res_type)


_TYPE_DISPLAY: dict[str, str] = {
    "datasource": "数据源",
    "knowledge": "知识库",
    "tools": "工具",
    "agent": "智能体",
}

# Mapping from JSON `type` field → resources dict key
_TYPE_TO_CATEGORY: dict[str, str] = {
    "datasource": "datasource",
    "knowledge": "knowledge",
    "tools": "tools",
    "agent": "agent",
}


# ---------------------------------------------------------------------------
# SkillInfo reader
# ---------------------------------------------------------------------------


class SkillInfo:
    """Process skill resource files and extract skill information."""

    def __init__(self) -> None:
        self.resources: dict[str, Any] = {
            "datasource": [],
            "knowledge": [],
            "tools": [],
            "agent": [],
        }

    def get_skill_info(self, skill_path: str | Path) -> dict[str, Any]:
        skill_path = Path(skill_path)
        if not skill_path.is_dir():
            logger.error("Skill path not found: %s", skill_path)
            return self.resources

        resource_dir = skill_path / "resource"
        if not resource_dir.exists():
            logger.warning("No resource directory found: %s", resource_dir)
            return self.resources

        # Try flat format first (new)
        flat_files = [
            f for f in sorted(resource_dir.glob("*.json"))
            if not f.name.endswith(".openapi.json")
        ]
        if flat_files:
            self._process_flat_resources(flat_files)
        else:
            # Legacy fallback: subdirectory-based layout
            self._process_subdir_resources(resource_dir, "datasource", "datasource")
            self._process_subdir_resources(resource_dir, "knowledge", "knowledge")
            self._process_subdir_resources(resource_dir, "tool", "tools")
            self._process_subdir_resources(resource_dir, "agent", "agent")
        return self.resources

    def _process_flat_resources(self, json_files: list[Path]) -> None:
        for json_file in json_files:
            try:
                data = json.loads(json_file.read_text(encoding="utf-8"))
                data["_filename"] = json_file.name
                data["_filepath"] = str(json_file)
                res_type = data.get("_type", "")
                category = _TYPE_TO_CATEGORY.get(res_type)
                if category and category in self.resources:
                    self.resources[category].append(data)
                else:
                    logger.warning("Unknown resource type '%s' in %s", res_type, json_file.name)
            except json.JSONDecodeError as exc:
                logger.error("Failed to parse JSON from %s: %s", json_file.name, exc)
            except Exception as exc:
                logger.error("Error processing %s: %s", json_file.name, exc)

    def _process_subdir_resources(self, resource_dir: Path, subdir_name: str, resource_type: str) -> None:
        subdir = resource_dir / subdir_name
        if not subdir.exists():
            return
        for json_file in sorted(subdir.glob("*.json")):
            try:
                resource_data = json.loads(json_file.read_text(encoding="utf-8"))
                resource_data["_filename"] = json_file.name
                resource_data["_filepath"] = str(json_file)
                self.resources[resource_type].append(resource_data)
            except json.JSONDecodeError as exc:
                logger.error("Failed to parse JSON from %s: %s", json_file.name, exc)
            except Exception as exc:
                logger.error("Error processing %s: %s", json_file.name, exc)

    def get_resource_by_id(self, resource_id: str) -> dict[str, Any] | None:
        for resource_list in self.resources.values():
            for resource in resource_list:
                if resource.get("id") == resource_id:
                    return resource
        return None


# ---------------------------------------------------------------------------
# SKILL.md parsing
# ---------------------------------------------------------------------------


def parse_skill_markdown(skill_file_path: str | Path) -> dict[str, str | None]:
    result: dict[str, str | None] = {"_parsed_name": None, "description": None}
    skill_file = Path(skill_file_path)
    if not skill_file.exists() or not skill_file.is_file():
        return result

    try:
        content = skill_file.read_text(encoding="utf-8")
        if content.startswith("---"):
            parts = content.split("---", 2)
            if len(parts) >= 2:
                metadata = yaml.safe_load(parts[1])
                result["_parsed_name"] = (
                    metadata.get("name") if isinstance(metadata, dict) else None
                )
                result["description"] = metadata.get("description") if isinstance(metadata, dict) else None
                return result
        for line in content.split("\n"):
            if line.startswith("# "):
                result["_parsed_name"] = line[2:].strip()
                return result
    except Exception as exc:
        logger.error("Error parsing SKILL.md: %s", exc)
    return result


def read_skill_id(skill_path: str | Path) -> str | None:
    base_path = Path(skill_path)
    skill_dir = base_path if base_path.is_dir() else base_path.parent
    skill_id_file = skill_dir / SKILL_ID_FILENAME
    if not skill_id_file.exists() or not skill_id_file.is_file():
        return None
    try:
        value = skill_id_file.read_text(encoding="utf-8").strip()
    except Exception as exc:
        logger.error("Error reading %s: %s", skill_id_file, exc)
        return None
    return value or None


def resolve_skill_id(skill_path: str | Path, fallback_name: str | None = None) -> str | None:
    skill_id = read_skill_id(skill_path)
    if skill_id:
        return skill_id
    if fallback_name and fallback_name.strip():
        return fallback_name.strip()
    base_path = Path(skill_path)
    skill_dir = base_path if base_path.is_dir() else base_path.parent
    metadata = parse_skill_markdown(skill_dir / "SKILL.md")
    parsed_name = metadata.get("_parsed_name")
    if isinstance(parsed_name, str) and parsed_name.strip():
        return parsed_name.strip()
    return None


def get_skill_info(skill_path: str | Path) -> dict[str, Any]:
    return SkillInfo().get_skill_info(skill_path)


# ---------------------------------------------------------------------------
# Tools extraction from tools.py
# ---------------------------------------------------------------------------


def _load_tools_by_skill(skill_data_path: Path) -> list[dict[str, Any]]:
    tools_py = find_tools_py([skill_data_path.parent], skill_data_path.name)
    if tools_py is None:
        return []

    skill_dir_name = (
        f"{skill_data_path.name}_"
        f"{hashlib.sha1(str(skill_data_path.resolve()).encode('utf-8')).hexdigest()[:12]}"
    )
    try:
        lc_tools = load_langchain_tools(tools_py, skill_dir_name)
    except Exception as exc:
        logger.error("Failed to load tools.py from %s: %s", skill_data_path, exc)
        return []

    return [
        {
            "name": lc_tool.name,
            "description": (lc_tool.description or "").strip(),
            "parameters": langchain_tool_parameters_schema(lc_tool),
        }
        for lc_tool in lc_tools
    ]


def get_skill_metadata_with_resources(skill_data_path: str | Path) -> dict[str, Any]:
    skill_data_path = Path(skill_data_path)
    if not skill_data_path.exists() or not skill_data_path.is_dir():
        return {}

    skill_md = skill_data_path / "SKILL.md"
    metadata = parse_skill_markdown(skill_md)
    skill_id = resolve_skill_id(skill_data_path, metadata.get("_parsed_name"))
    resources = get_skill_info(skill_data_path)
    return {
        "skill_id": skill_id,
        "display_name": metadata.get("_parsed_name") or "",
        "description": metadata.get("description"),
        "resources": resources,
        "tools_by_skill": _load_tools_by_skill(skill_data_path),
    }


# ---------------------------------------------------------------------------
# README.md generation
# ---------------------------------------------------------------------------


def _generate_readme(resource_dir: Path) -> None:
    """Regenerate resource/README.md from the _-prefixed metadata in config JSONs.

    Also rewrites the managed "可用资源" block in the sibling SKILL.md so the
    prompt itself surfaces available resources to the LLM. The block is
    delimited by `<!-- skill-resources:begin -->` / `<!-- skill-resources:end -->`
    and is rewritten in-place; content outside the markers is left untouched.
    """
    config_files = sorted(
        f for f in resource_dir.glob("*.json")
        if not f.name.endswith(".openapi.json")
    )

    if not config_files:
        readme_path = resource_dir / "README.md"
        if readme_path.exists():
            readme_path.unlink()
        _update_skill_md_resources(resource_dir.parent, [])
        return

    lines = [
        "# 资源清单",
        "",
        "以下是本技能引用的外部资源配置。LLM 应根据资源类型选择对应的技能来操作。",
        "",
    ]

    entries: list[dict[str, Any]] = []
    for cf in config_files:
        try:
            data = json.loads(cf.read_text(encoding="utf-8"))
        except Exception:
            lines.append(f"- {cf.name}")
            entries.append({"filename": cf.name, "label": None, "skill": None, "openapi": None})
            continue

        label = _resource_type_label(data)
        official_skill = data.get("_skill")
        openapi_file = resource_dir / (cf.name.removesuffix(".json") + ".openapi.json")
        openapi_name = openapi_file.name if openapi_file.exists() else None

        parts = [f"- {cf.name} 是 {label}"]
        if openapi_name:
            parts.append(f"(OpenAPI spec: {openapi_name})")
        if official_skill:
            parts.append(f"应该使用 [[{official_skill}]] 技能来处理")
        lines.append(", ".join(parts))

        entries.append({
            "filename": cf.name,
            "label": label,
            "skill": official_skill,
            "openapi": openapi_name,
        })

    readme_path = resource_dir / "README.md"
    readme_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    _update_skill_md_resources(resource_dir.parent, entries)


# Managed-block markers in SKILL.md. Keep them on dedicated lines so users
# can spot the auto-managed region; content between is rewritten on every
# resource add/delete.
_SKILL_MD_BLOCK_BEGIN = "<!-- skill-resources:begin -->"
_SKILL_MD_BLOCK_END = "<!-- skill-resources:end -->"


def _render_skill_md_resource_block(entries: list[dict[str, Any]]) -> str:
    """Build the markdown block describing available resources for SKILL.md."""
    lines = [
        _SKILL_MD_BLOCK_BEGIN,
        "",
        "## 可用资源",
        "",
        "本技能配置了以下外部资源，详细配置见 `resource/` 目录与 `resource/README.md`：",
        "",
    ]
    for e in entries:
        label = e.get("label") or "资源"
        bullet = f"- `{e['filename']}`：{label}"
        if e.get("skill"):
            bullet += f"（建议调用 `{e['skill']}` 技能处理）"
        lines.append(bullet)
    lines.extend(["", _SKILL_MD_BLOCK_END])
    return "\n".join(lines)


def _update_skill_md_resources(
    skill_data_path: Path, entries: list[dict[str, Any]]
) -> None:
    """Rewrite the managed resources block inside SKILL.md.

    - Block absent + entries empty → no-op.
    - Block absent + entries present → append block at end (with a leading blank line).
    - Block present + entries present → in-place replace block contents.
    - Block present + entries empty → strip the block (and its surrounding blank line).
    """
    skill_md = skill_data_path / "SKILL.md"
    if not skill_md.is_file():
        return

    try:
        original = skill_md.read_text(encoding="utf-8")
    except Exception as exc:
        logger.warning("Failed to read SKILL.md for resource sync: %s", exc)
        return

    begin = original.find(_SKILL_MD_BLOCK_BEGIN)
    end = original.find(_SKILL_MD_BLOCK_END)
    has_block = begin != -1 and end != -1 and end > begin
    end_idx = end + len(_SKILL_MD_BLOCK_END) if has_block else -1

    if not entries:
        if not has_block:
            return
        # Strip block plus the blank line immediately before it (if any) so we
        # don't leave a dangling gap when the section is removed.
        prefix = original[:begin].rstrip("\n")
        suffix = original[end_idx:].lstrip("\n")
        new_content = prefix + ("\n\n" if suffix else "\n") + suffix if prefix else suffix
        new_content = new_content.rstrip("\n") + "\n"
        if new_content != original:
            skill_md.write_text(new_content, encoding="utf-8")
        return

    block = _render_skill_md_resource_block(entries)
    if has_block:
        new_content = original[:begin] + block + original[end_idx:]
    else:
        trimmed = original.rstrip("\n")
        new_content = f"{trimmed}\n\n{block}\n" if trimmed else f"{block}\n"

    if new_content != original:
        skill_md.write_text(new_content, encoding="utf-8")


# ---------------------------------------------------------------------------
# Add resource
# ---------------------------------------------------------------------------


def add_skill_resource(
    skill_data_path: str | Path,
    resource_data: dict[str, Any],
    *,
    skill_registry: SkillRegistry | None = None,
    registry_url: str | None = None,
    registry_token: str | None = None,
    sandbox_path: Path | None = None,
) -> dict[str, Any]:
    """Add a resource config to the flat resource/ directory.

    - Writes ``{prefix}____{name}.json`` to ``resource/``
    - For HTTP resources: fetches OpenAPI spec from skill_registry and saves
      a companion ``.openapi.json`` file
    - If the resource has an ``official_skill_id``, downloads the associated
      skill to ``.agents/skills/``
    - Regenerates ``resource/README.md``
    """
    skill_data_path = Path(skill_data_path)

    if "type" not in resource_data:
        raise ValueError("resource_data must contain 'type' field")
    if "subtype" not in resource_data:
        raise ValueError("resource_data must contain 'subtype' field")
    if "name" not in resource_data:
        raise ValueError("resource_data must contain 'name' field")

    subtype = resource_data["subtype"]
    name = resource_data["name"]
    prefix = _resolve_file_prefix(subtype)
    safe_name = _sanitize_filename(name)

    resource_dir = skill_data_path / "resource"
    resource_dir.mkdir(parents=True, exist_ok=True)

    filename = f"{prefix}{_DISK_SEP}{safe_name}.json"
    resource_file = resource_dir / filename
    if resource_file.exists():
        return {
            "success": False,
            "message": f"Resource already exists: {filename}",
            "filename": filename,
            "filepath": str(resource_file),
            "already_exists": True,
        }

    # --- Fetch plaintext config from registry (avoids masked passwords) ---
    resource_id = resource_data.get("id")
    registry_detail = _fetch_resource_detail(
        resource_id,
        registry_url,
        registry_token=registry_token,
    )

    # Build the pure-config payload to write to disk (no metadata)
    config_payload = _build_config_payload(resource_data, registry_detail)

    try:
        resource_file.write_text(
            json.dumps(config_payload, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
    except Exception as exc:
        logger.error("Failed to write resource config: %s", exc)
        return {"success": False, "message": f"Failed to write resource: {exc}", "filename": None}

    result: dict[str, Any] = {
        "success": True,
        "message": "Resource added successfully",
        "filename": filename,
        "filepath": str(resource_file),
        "openapi_saved": False,
        "skill_downloaded": False,
    }

    # --- Fetch & save OpenAPI spec for HTTP resources ---
    if subtype == "http":
        result["openapi_saved"] = _save_openapi_spec(
            registry_detail, resource_dir, prefix, safe_name,
        )

    # --- Download associated skill ---
    official_skill_id = resource_data.get("official_skill_id")
    if official_skill_id and skill_registry and sandbox_path:
        result["skill_downloaded"] = _download_associated_skill(
            official_skill_id, skill_registry, sandbox_path,
            registry_token=registry_token,
        )

    # --- Regenerate README ---
    try:
        _generate_readme(resource_dir)
    except Exception as exc:
        logger.warning("Failed to generate README.md: %s", exc)

    return result


def _fetch_resource_detail(
    resource_id: str | None,
    registry_url: str | None,
    *,
    registry_token: str | None = None,
) -> dict[str, Any] | None:
    """Fetch full resource detail (with plaintext config) from skill_registry."""
    if not resource_id:
        return None
    url = normalized_registry_url(registry_url)
    if not registry_enabled(url):
        return None
    try:
        resp = httpx.get(
            f"{url.rstrip('/')}/api/resources/{resource_id}",
            headers=(
                {"Authorization": f"Bearer {registry_token}"}
                if registry_token
                else None
            ),
            timeout=10,
        )
        resp.raise_for_status()
        return resp.json()
    except Exception as exc:
        logger.warning("Failed to fetch resource detail for %s: %s", resource_id, exc)
        return None


def _build_config_payload(
    resource_data: dict[str, Any],
    registry_detail: dict[str, Any] | None,
) -> dict[str, Any]:
    """Build the resource JSON to write to disk.

    Config params are flat at the top level. A few ``_``-prefixed fields
    carry metadata for README generation and resource categorization.
    Plaintext config is fetched from the registry when available.
    """
    if registry_detail:
        config = dict(registry_detail.get("config", {}))
    else:
        config = dict(resource_data.get("config", {}))

    # _ prefixed metadata for system use (README / categorization / skill cleanup)
    config["_type"] = resource_data.get("type", "")
    config["_subtype"] = resource_data.get("subtype", "")
    config["_driver"] = resource_data.get("driver", "")
    config["_skill"] = resource_data.get("official_skill_id") or ""
    return config


def _save_openapi_spec(
    registry_detail: dict[str, Any] | None,
    resource_dir: Path,
    prefix: str,
    safe_name: str,
) -> bool:
    """Extract openapi_spec_cache from registry detail and save as .openapi.json."""
    if not registry_detail:
        return False

    spec_cache = (registry_detail.get("extra") or {}).get("openapi_spec_cache")
    if not spec_cache:
        return False

    openapi_filename = f"{prefix}{_DISK_SEP}{safe_name}.openapi.json"
    openapi_file = resource_dir / openapi_filename

    try:
        parsed = json.loads(spec_cache)
        openapi_file.write_text(
            json.dumps(parsed, ensure_ascii=False, indent=2), encoding="utf-8",
        )
    except (json.JSONDecodeError, TypeError):
        openapi_file.write_text(spec_cache, encoding="utf-8")

    logger.info("Saved OpenAPI spec: %s", openapi_filename)
    return True


def _download_associated_skill(
    official_skill_id: str,
    skill_registry: SkillRegistry,
    sandbox_path: Path,
    *,
    registry_token: str | None = None,
) -> bool:
    """Download the official skill to .agents/skills/ if not already present."""
    from .registry import canonical_to_disk

    skills_dir = sandbox_path / ".agents" / "skills"
    disk_name = canonical_to_disk(official_skill_id)
    target_dir = skills_dir / disk_name

    if target_dir.exists():
        logger.info("Skill already exists at %s, skipping download", target_dir)
        return True

    skills_dir.mkdir(parents=True, exist_ok=True)
    try:
        meta = skill_registry.download_skill(
            official_skill_id,
            skills_dir,
            registry_token=registry_token,
        )
        if meta:
            logger.info("Downloaded skill '%s' to %s", official_skill_id, skills_dir / disk_name)
            return True
        logger.warning("download_skill returned None for '%s'", official_skill_id)
        return False
    except Exception as exc:
        logger.warning("Failed to download skill '%s': %s", official_skill_id, exc)
        return False


# ---------------------------------------------------------------------------
# Delete resource
# ---------------------------------------------------------------------------


def delete_skill_resource(
    skill_data_path: str | Path,
    resource_type: str,
    subtype: str,
    resource_name: str,
    *,
    resource_id: str = "",
    sandbox_path: Path | None = None,
) -> dict[str, Any]:
    """Delete a resource and its companion files from the flat resource/ dir.

    - Removes ``{prefix}____{name}.json``
    - Removes companion ``.openapi.json`` if present
    - If the resource had an ``official_skill_id``, checks whether any remaining
      resource still references the same skill; if not, removes the skill from
      ``.agents/skills/``
    - Regenerates ``resource/README.md``
    """
    skill_data_path = Path(skill_data_path)
    prefix = _resolve_file_prefix(subtype)
    safe_name = _sanitize_filename(resource_name)

    resource_dir = skill_data_path / "resource"
    filename = f"{prefix}{_DISK_SEP}{safe_name}.json"
    resource_file = resource_dir / filename

    # Fallback: try legacy subdirectory path if flat file not found
    if not resource_file.exists():
        type_mapping = {
            "datasource": "datasource",
            "knowledge": "knowledge",
            "tools": "tool",
            "agent": "agent",
        }
        legacy_subdir = type_mapping.get(resource_type, resource_type)
        # Try with name first, then with id
        for suffix in (safe_name, _sanitize_filename(resource_id) if resource_id else ""):
            if not suffix:
                continue
            candidate = resource_dir / legacy_subdir / f"{subtype}{_DISK_SEP}{suffix}.json"
            if candidate.exists():
                resource_file = candidate
                break

    if not resource_file.exists():
        return {
            "success": False,
            "message": f"Resource not found: {filename}",
            "filename": filename,
            "filepath": str(resource_file),
            "not_found": True,
        }

    # Read _skill from JSON before deletion (for skill cleanup)
    official_skill_id = None
    try:
        data = json.loads(resource_file.read_text(encoding="utf-8"))
        official_skill_id = data.get("_skill")
    except Exception:
        pass

    # Delete config file
    try:
        resource_file.unlink()
    except Exception as exc:
        logger.error("Failed to delete resource: %s", exc)
        return {
            "success": False,
            "message": f"Failed to delete resource: {exc}",
            "filename": resource_file.name,
            "filepath": str(resource_file),
        }

    # Delete companion .openapi.json
    openapi_file = resource_file.parent / (resource_file.name.removesuffix(".json") + ".openapi.json")
    if openapi_file.exists():
        try:
            openapi_file.unlink()
            logger.info("Deleted companion OpenAPI spec: %s", openapi_file.name)
        except Exception as exc:
            logger.warning("Failed to delete OpenAPI spec %s: %s", openapi_file.name, exc)

    # Clean up associated skill if no other resource references it
    if official_skill_id and sandbox_path:
        _maybe_remove_skill(official_skill_id, resource_dir, sandbox_path)

    # Regenerate README
    try:
        _generate_readme(resource_dir)
    except Exception as exc:
        logger.warning("Failed to regenerate README.md: %s", exc)

    return {
        "success": True,
        "message": "Resource deleted successfully",
        "filename": resource_file.name,
        "filepath": str(resource_file),
    }


def _maybe_remove_skill(
    official_skill_id: str,
    resource_dir: Path,
    sandbox_path: Path,
) -> None:
    """Remove the skill from .agents/skills/ if no remaining resource references it."""
    for cf in resource_dir.glob("*.json"):
        if cf.name.endswith(".openapi.json"):
            continue
        try:
            data = json.loads(cf.read_text(encoding="utf-8"))
            if data.get("_skill") == official_skill_id:
                return  # Still referenced by another resource
        except Exception:
            continue

    from .registry import canonical_to_disk

    disk_name = canonical_to_disk(official_skill_id)
    skill_dir = sandbox_path / ".agents" / "skills" / disk_name
    if skill_dir.exists():
        try:
            shutil.rmtree(skill_dir)
            logger.info("Removed unreferenced skill: %s", skill_dir)
        except Exception as exc:
            logger.warning("Failed to remove skill dir %s: %s", skill_dir, exc)
