"""Publish BA-owned langchain2cli and legacy skill MCP adapters through BSS.

Node runtime components are delivered by the BSS image, never installed here.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import TYPE_CHECKING

from .asset_state import SandboxAsset
from ._grpc_assets import prepare_optional, put_assets_if_changed
from ._retired_cli_assets import retire_grpc_cli_assets

if TYPE_CHECKING:
    from .sandbox_service_provider import SandboxServiceProvider

logger = logging.getLogger(__name__)

_CLI_DEST = "/usr/local"


def _resolve_langchain2cli() -> Path | None:
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "builtin" / "clis" / "langchain2cli" / "langchain2cli.py"
        if candidate.is_file():
            return candidate
    return None


async def ensure_sandbox_cli_assets(
    provider: SandboxServiceProvider, container_id: str
) -> None:
    """Install business adapters only; the node owns blade/browserd/chrome."""
    langchain2cli = _resolve_langchain2cli()
    legacy_mcp_source = Path(__file__).resolve().parents[1] / "skills" / "legacy_mcp_adapter.py"
    # Each business tool is optional and independent. A retired tool is absent,
    # not an error in the base sandbox or another tool's publication.
    for name, source in (
        ("bin/langchain2cli", langchain2cli),
        ("lib/blade/legacy_skill_mcp.py", legacy_mcp_source),
    ):
        if source is None or not await provider_asset_exists(source):
            logger.warning("optional business CLI is not installed: %s", name)
            continue
        asset = SandboxAsset(name, source, 0o555)
        await prepare_optional(name, lambda asset=asset: put_assets_if_changed(
            provider, container_id, assets=(asset,), dest=_CLI_DEST, label=name,
        ))
    await retire_grpc_cli_assets(provider, container_id)


async def provider_asset_exists(source: Path) -> bool:
    from .blocking_io import sandbox_support_to_thread
    return await sandbox_support_to_thread(source.is_file)
