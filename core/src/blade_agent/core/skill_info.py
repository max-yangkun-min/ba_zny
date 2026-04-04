"""Load and process skill information from skill resource files."""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any
import hashlib

import yaml

from blade_agent.core.tool_loader import load_langchain_tools, _extract_schema

logger = logging.getLogger(__name__)


class SkillInfo:
    """Process skill resource files and extract skill information."""

    def __init__(self):
        self.resources: dict[str, Any] = {
            "datasource": [],  # databases, message queues, emails, files
            "knowledge": [],  # knowledge bases (e.g., dify-rag)
            "tools": [],  # tools (e.g., mcp, http)
            "agent": [],  # external agents (e.g., dify, cc)
        }

    def get_skill_info(self, skill_path: str | Path) -> dict[str, Any]:
        """
        Load skill information from a skill directory.

        Args:
            skill_path: Path to the skill directory

        Returns:
            Dictionary containing all resource types and their configurations

        Example directory structure:
            skill_dir/
            ├── SKILL.md
            ├── tools.py
            ├── scripts/
            └── resource/
                ├── datasource/
                │   ├── db____mysql_001.json
                │   └── db____postgres_001.json
                ├── knowledge/
                │   └── dify____kg_001.json
                ├── tool/
                │   ├── mcp____xxx.json
                │   └── http____openai.json
                └── agent/
                    ├── mcp____agent_001.json
                    └── http____agent_002.json
        """
        skill_path = Path(skill_path)
        if not skill_path.is_dir():
            logger.error(f"Skill path not found: {skill_path}")
            return self.resources

        resource_dir = skill_path / "resource"
        if not resource_dir.exists():
            logger.warning(f"No resource directory found: {resource_dir}")
            return self.resources

        # Process each resource type directory
        self._process_resources(resource_dir, "datasource", "datasource")
        self._process_resources(resource_dir, "knowledge", "knowledge")
        self._process_resources(resource_dir, "tool", "tools")
        self._process_resources(resource_dir, "agent", "agent")

        return self.resources

    def _process_resources(self, resource_dir: Path, subdir_name: str, resource_type: str) -> None:
        """
        Process resources in a specific subdirectory.

        Args:
            resource_dir: Path to the resource directory
            subdir_name: Name of the subdirectory (e.g., 'datasource', 'knowledge')
            resource_type: Type key in results dict (e.g., 'datasource', 'knowledge', 'tools', 'agent')
        """
        subdir = resource_dir / subdir_name
        if not subdir.exists():
            return

        for json_file in sorted(subdir.glob("*.json")):
            try:
                content = json_file.read_text(encoding="utf-8")
                resource_data = json.loads(content)

                # Add filename mapping for reference
                # Format: {type}____{id}.json -> filename contains driver/subtype info
                resource_data["_filename"] = json_file.name
                resource_data["_filepath"] = str(json_file)

                self.resources[resource_type].append(resource_data)
                logger.debug(f"Loaded resource: {json_file.name}")

            except json.JSONDecodeError as e:
                logger.error(f"Failed to parse JSON from {json_file.name}: {e}")
            except Exception as e:
                logger.error(f"Error processing {json_file.name}: {e}")

    def get_resources_by_type(self, resource_type: str) -> list[dict[str, Any]]:
        """Get resources of a specific type."""
        return self.resources.get(resource_type, [])

    def get_resource_by_id(self, resource_id: str) -> dict[str, Any] | None:
        """Find a resource by its id across all types."""
        for resource_list in self.resources.values():
            for resource in resource_list:
                if resource.get("id") == resource_id:
                    return resource
        return None

    def to_dict(self) -> dict[str, Any]:
        """Export all resources as a dictionary."""
        return self.resources

    def to_json(self, indent: int = 2) -> str:
        """Export all resources as JSON string."""
        return json.dumps(self.resources, ensure_ascii=False, indent=indent)


def parse_skill_markdown(skill_file_path: str | Path) -> dict[str, str | None]:
    """
    Parse SKILL.md file to extract name and description.

    Args:
        skill_file_path: Path to SKILL.md file

    Returns:
        Dictionary with 'name' and 'description' keys (values can be None)
    """
    result: dict[str, str | None] = {"name": None, "description": None}

    skill_file = Path(skill_file_path)
    if not skill_file.exists() or not skill_file.is_file():
        return result

    try:
        content = skill_file.read_text(encoding="utf-8")
        if content.startswith("---"):
            parts = content.split("---", 2)
            if len(parts) >= 2:
                metadata = yaml.safe_load(parts[1])
                result["name"] = metadata.get("name") if isinstance(metadata, dict) else None
                result["description"] = metadata.get("description") if isinstance(metadata, dict) else None
                return result
        # Fallback: try to extract name from markdown heading
        lines = content.split("\n")
        for line in lines:
            if line.startswith("# "):
                result["name"] = line[2:].strip()
                result["description"] = None
                return result
        return result
    except Exception as e:
        logger.error(f"Error parsing SKILL.md: {e}")
        return result


def get_skill_info(skill_path: str | Path) -> dict[str, Any]:
    """
    Convenience function to load skill information.

    Args:
        skill_path: Path to the skill directory

    Returns:
        Dictionary containing all resource types and their configurations
    """
    processor = SkillInfo()
    return processor.get_skill_info(skill_path)


def _load_tools_by_skill(skill_data_path: Path) -> list[dict[str, Any]]:
    """
    Load tool definitions from tools.py in the skill directory.

    Uses importlib to dynamically import tools.py and extract tool metadata
    (name, description, parameters) from LangChain @tool functions.

    Args:
        skill_data_path: Path to the skill_data directory

    Returns:
        List of tool definition dicts with name, description, parameters
    """
    tools_py = skill_data_path / "tools.py"
    if not tools_py.exists():
        return []

    # Use a session-unique package suffix so tools.py relative imports do not
    # reuse the same cached package across different session sandboxes.
    skill_dir_name = f"{skill_data_path.name}_{hashlib.sha1(str(skill_data_path.resolve()).encode('utf-8')).hexdigest()[:12]}"
    try:
        lc_tools = load_langchain_tools(tools_py, skill_dir_name)
    except Exception as e:
        logger.error(f"Failed to load tools.py from {skill_data_path}: {e}")
        return []

    tool_defs = []
    for lc_tool in lc_tools:
        tool_defs.append({
            "name": lc_tool.name,
            "description": (lc_tool.description or "").strip(),
            "parameters": _extract_schema(lc_tool),
        })
    return tool_defs


def get_skill_metadata_with_resources(skill_data_path: str | Path) -> dict[str, Any]:
    """
    Load complete skill information including metadata and resources.

    Args:
        skill_data_path: Path to the skill_data directory

    Returns:
        Dictionary containing:
        - name: Skill name (from SKILL.md metadata or heading)
        - description: Skill description (from SKILL.md metadata)
        - resources: All resources including data, knowledge, tools, agent
        - tools_by_skill: Tool definitions loaded from tools.py
    """
    skill_data_path = Path(skill_data_path)
    result: dict[str, Any] = {
        "name": None,
        "description": None,
        "resources": {
            "datasource": [],
            "knowledge": [],
            "tools": [],
            "agent": [],
        },
        "tools_by_skill": [],
    }

    # Parse SKILL.md for metadata
    skill_file = skill_data_path / "SKILL.md"
    skill_metadata = parse_skill_markdown(skill_file)
    result["name"] = skill_metadata.get("name")
    result["description"] = skill_metadata.get("description")

    # Load resources
    resources = get_skill_info(skill_data_path)
    result["resources"] = resources

    # Load tool definitions from tools.py
    result["tools_by_skill"] = _load_tools_by_skill(skill_data_path)

    return result


def add_skill_resource(
    skill_data_path: str | Path,
    resource_data: dict[str, Any],
) -> dict[str, Any]:
    """
    Add a new resource to a skill's resource directory.

    Args:
        skill_data_path: Path to the skill_data directory
        resource_data: Dictionary containing resource configuration with:
            - type: 'datasource', 'knowledge', 'tools', or 'agent'
            - subtype: subtype of the resource (e.g., 'db', 'api')
            - id: resource id
            - (other fields): all other configuration fields

    Returns:
        Dictionary with:
        - success: bool indicating success
        - message: str with status message
        - filename: str with the created filename (if successful)
        - filepath: str with the full file path (if successful)

    Raises:
        ValueError: If resource_data is missing required fields
    """
    skill_data_path = Path(skill_data_path)

    # Map resource_type to subdirectory name
    type_mapping = {
        "datasource": "datasource",
        "knowledge": "knowledge",
        "tools": "tool",
        "agent": "agent",
    }

    # Validate required fields
    if "type" not in resource_data:
        raise ValueError("resource_data must contain 'type' field")
    if "subtype" not in resource_data:
        raise ValueError("resource_data must contain 'subtype' field")
    if "id" not in resource_data:
        raise ValueError("resource_data must contain 'id' field")

    resource_type = resource_data["type"]
    if resource_type not in type_mapping:
        raise ValueError(f"Invalid resource type: {resource_type}. Must be one of {list(type_mapping.keys())}")

    subdir_name = type_mapping[resource_type]
    resource_dir = skill_data_path / "resource" / subdir_name

    # Create resource directory if it doesn't exist
    resource_dir.mkdir(parents=True, exist_ok=True)

    # Generate filename: {subtype}____{id}.json
    subtype = resource_data["subtype"]
    resource_id = resource_data["id"]
    filename = f"{subtype}____{resource_id}.json"
    resource_file = resource_dir / filename

    # Check if resource already exists
    if resource_file.exists():
        return {
            "success": False,
            "message": f"Resource already exists: {filename}",
            "filename": filename,
            "filepath": str(resource_file),
            "already_exists": True,
        }

    # Write resource data to JSON file
    try:
        resource_content = json.dumps(resource_data, ensure_ascii=False, indent=2)
        resource_file.write_text(resource_content, encoding="utf-8")

        logger.info(f"Successfully added resource: {resource_file}")
        return {
            "success": True,
            "message": "Resource added successfully",
            "filename": filename,
            "filepath": str(resource_file),
        }
    except Exception as e:
        logger.error(f"Failed to add resource: {e}")
        return {
            "success": False,
            "message": f"Failed to add resource: {str(e)}",
            "filename": None,
        }


def delete_skill_resource(
    skill_data_path: str | Path,
    resource_type: str,
    subtype: str,
    resource_id: str,
) -> dict[str, Any]:
    """Delete a resource JSON file from a skill's resource directory."""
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

    subdir_name = type_mapping[resource_type]
    resource_file = (
        skill_data_path / "resource" / subdir_name / f"{subtype}____{resource_id}.json"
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
        logger.info(f"Successfully deleted resource: {resource_file}")
        return {
            "success": True,
            "message": "Resource deleted successfully",
            "filename": resource_file.name,
            "filepath": str(resource_file),
        }
    except Exception as e:
        logger.error(f"Failed to delete resource: {e}")
        return {
            "success": False,
            "message": f"Failed to delete resource: {str(e)}",
            "filename": resource_file.name,
            "filepath": str(resource_file),
        }
