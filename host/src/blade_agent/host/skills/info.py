"""Helpers for reading skill metadata and resource manifests."""

from __future__ import annotations

import hashlib
import json
import logging
from pathlib import Path
from typing import Any

import yaml

from .loader import _extract_schema, load_langchain_tools

logger = logging.getLogger(__name__)
SKILL_ID_FILENAME = ".skill_id"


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

        self._process_resources(resource_dir, "datasource", "datasource")
        self._process_resources(resource_dir, "knowledge", "knowledge")
        self._process_resources(resource_dir, "tool", "tools")
        self._process_resources(resource_dir, "agent", "agent")
        return self.resources

    def _process_resources(self, resource_dir: Path, subdir_name: str, resource_type: str) -> None:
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


def _load_tools_by_skill(skill_data_path: Path) -> list[dict[str, Any]]:
    tools_py = skill_data_path / "tools.py"
    if not tools_py.exists():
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
            "parameters": _extract_schema(lc_tool),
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
        "description": metadata.get("description"),
        "resources": resources,
        "tools_by_skill": _load_tools_by_skill(skill_data_path),
    }


def add_skill_resource(skill_data_path: str | Path, resource_data: dict[str, Any]) -> dict[str, Any]:
    skill_data_path = Path(skill_data_path)
    type_mapping = {
        "datasource": "datasource",
        "knowledge": "knowledge",
        "tools": "tool",
        "agent": "agent",
    }

    if "type" not in resource_data:
        raise ValueError("resource_data must contain 'type' field")
    if "subtype" not in resource_data:
        raise ValueError("resource_data must contain 'subtype' field")
    if "id" not in resource_data:
        raise ValueError("resource_data must contain 'id' field")

    resource_type = resource_data["type"]
    if resource_type not in type_mapping:
        raise ValueError(f"Invalid resource type: {resource_type}. Must be one of {list(type_mapping.keys())}")

    resource_dir = skill_data_path / "resource" / type_mapping[resource_type]
    resource_dir.mkdir(parents=True, exist_ok=True)

    filename = f"{resource_data['subtype']}____{resource_data['id']}.json"
    resource_file = resource_dir / filename
    if resource_file.exists():
        return {
            "success": False,
            "message": f"Resource already exists: {filename}",
            "filename": filename,
            "filepath": str(resource_file),
            "already_exists": True,
        }

    try:
        resource_file.write_text(
            json.dumps(resource_data, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        return {
            "success": True,
            "message": "Resource added successfully",
            "filename": filename,
            "filepath": str(resource_file),
        }
    except Exception as exc:
        logger.error("Failed to add resource: %s", exc)
        return {
            "success": False,
            "message": f"Failed to add resource: {exc}",
            "filename": None,
        }


def delete_skill_resource(
    skill_data_path: str | Path,
    resource_type: str,
    subtype: str,
    resource_id: str,
) -> dict[str, Any]:
    skill_data_path = Path(skill_data_path)
    type_mapping = {
        "datasource": "datasource",
        "knowledge": "knowledge",
        "tools": "tool",
        "agent": "agent",
    }

    if resource_type not in type_mapping:
        raise ValueError(
            f"Invalid resource type: {resource_type}. Must be one of {list(type_mapping.keys())}"
        )
    if not subtype:
        raise ValueError("subtype is required")
    if not resource_id:
        raise ValueError("resource_id is required")

    resource_file = (
        skill_data_path / "resource" / type_mapping[resource_type] / f"{subtype}____{resource_id}.json"
    )
    if not resource_file.exists():
        return {
            "success": False,
            "message": f"Resource not found: {resource_file.name}",
            "filename": resource_file.name,
            "filepath": str(resource_file),
            "not_found": True,
        }

    try:
        resource_file.unlink()
        return {
            "success": True,
            "message": "Resource deleted successfully",
            "filename": resource_file.name,
            "filepath": str(resource_file),
        }
    except Exception as exc:
        logger.error("Failed to delete resource: %s", exc)
        return {
            "success": False,
            "message": f"Failed to delete resource: {exc}",
            "filename": resource_file.name,
            "filepath": str(resource_file),
        }
