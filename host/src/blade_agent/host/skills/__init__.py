"""Skill registry and execution helpers."""

from .info import (
    SKILL_ID_FILENAME,
    add_skill_resource,
    delete_skill_resource,
    get_skill_info,
    get_skill_metadata_with_resources,
    parse_skill_markdown,
    read_skill_id,
    resolve_skill_id,
)
from .installer import (
    PartnerSkillFile,
    PartnerSkillInstallRequest,
    PartnerSkillInstallResult,
    PartnerSkillValidationError,
    install_partner_skill,
)
from .loader import ToolDef, ToolLoader
from .mcp import McpClient, McpRegistry
from .registry import (
    SkillMeta,
    SkillPathConflictError,
    SkillRegistry,
    SKILL_REGISTRY_URL,
    _extract_skill_meta_from_content,
    canonical_to_disk,
    disk_to_canonical,
    should_auto_search,
)

__all__ = [
    "_extract_skill_meta_from_content",
    "add_skill_resource",
    "canonical_to_disk",
    "delete_skill_resource",
    "disk_to_canonical",
    "get_skill_info",
    "get_skill_metadata_with_resources",
    "McpClient",
    "McpRegistry",
    "parse_skill_markdown",
    "PartnerSkillFile",
    "PartnerSkillInstallRequest",
    "PartnerSkillInstallResult",
    "PartnerSkillValidationError",
    "read_skill_id",
    "resolve_skill_id",
    "SKILL_ID_FILENAME",
    "SKILL_REGISTRY_URL",
    "SkillMeta",
    "SkillPathConflictError",
    "SkillRegistry",
    "should_auto_search",
    "ToolDef",
    "ToolLoader",
    "install_partner_skill",
]
