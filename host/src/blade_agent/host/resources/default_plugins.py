"""One-time default selection for newly created, owned conversations.

Callers choose which creation flows support account plugins. Restores, imports and
special-purpose sessions must not run this on existing conversations.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING
from pathlib import Path

import sqlalchemy as sa

from .. import db
from .builtin_packages import builtin_packages, selectable_builtin_packages
from .fetch import read_manifest_bytes
from .hub import InstalledItem
from .limits import LIMITS
from .plugin_display import read_plugin_display

if TYPE_CHECKING:
    from .runtime import ResourceRuntime

logger = logging.getLogger(__name__)
DEFAULT_PLUGIN_TIMEOUT = 10.0
# Cancellation must drain in-flight database/file writes, but request latency
# must not include that drain. Keep strong references until cleanup completes.
_pending_defaults: set[asyncio.Task[None]] = set()



async def enable_default_plugins(
    resources: ResourceRuntime,
    db_path: Path,
    session_id: str,
    user_id: str,
    *,
    registry_token_for: Callable[[], Awaitable[str | None]],
    enabled_plugin_ids: frozenset[str] = frozenset(),
    disabled_plugin_ids: frozenset[str] = frozenset(),
) -> None:
    """Await normal activation, with one budget for discovery and preparation.

    Selection and failure persistence use the existing activation/store paths, so
    the plugin list can show failures and the user can retry or disable them.
    """
    async def activate(item: InstalledItem, package: Path) -> None:
        name = item.name
        try:
            await resources.set_plugin_active(
                session_id, name, True, registry_token_for=registry_token_for,
                installed_plugin=item, cached_package=package
            )
        except asyncio.CancelledError:
            await resources._record_plugin_error(session_id, name, "插件启用超时，请重试")
            raise
        except Exception:
            logger.warning("default plugin %s activation failed", name, exc_info=True)
            await resources._record_plugin_error(session_id, name, "插件暂不可用，请重试")

    async def prepare() -> None:
        try:
            plugins, needs_catalog = await asyncio.to_thread(
                read_default_plugins, db_path, user_id, enabled_plugin_ids, disabled_plugin_ids
            )
            async def discover() -> None:
                # SDK/PA can create without ever opening the Web catalog. Reuse
                # its cold discovery/cache publication before reading defaults.
                # Run alongside warm activation so an outage cannot delay it.
                try:
                    await resources.plugin_catalog.list_for_user(
                        user_id, token=await registry_token_for(),
                    )
                    discovered, _ = await asyncio.to_thread(
                        read_default_plugins, db_path, user_id, enabled_plugin_ids, disabled_plugin_ids
                    )
                    known = {item.name for item, _ in plugins}
                    await asyncio.gather(
                        *(activate(item, package) for item, package in discovered if item.name not in known),
                        return_exceptions=True,
                    )
                except Exception:
                    logger.warning("default plugin discovery unavailable for %s", user_id, exc_info=True)

            cold = [discover()] if needs_catalog and resources.plugin_catalog is not None else []
            await asyncio.gather(
                *(activate(item, package) for item, package in plugins), *cold,
                return_exceptions=True,
            )
        except Exception:
            # Registry outages must not invalidate a successfully created session.
            logger.warning("default plugins unavailable for session %s", session_id, exc_info=True)

    task = asyncio.create_task(prepare(), name=f"default-plugins:{session_id}")
    _pending_defaults.add(task)
    task.add_done_callback(_pending_defaults.discard)
    try:
        done, _ = await asyncio.wait({task}, timeout=DEFAULT_PLUGIN_TIMEOUT)
        if not done:
            logger.warning("default plugins timed out for session %s", session_id)
            task.cancel()
    except asyncio.CancelledError:
        task.cancel()
        raise



def read_default_plugins(
    db_path: Path,
    user_id: str,
    enabled_plugin_ids: frozenset[str] = frozenset(),
    disabled_plugin_ids: frozenset[str] = frozenset(),
) -> tuple[list[tuple[InstalledItem, Path]], bool]:
    """Read cached defaults and whether the account needs cold discovery.

    An empty installation mirror or missing package needs the existing catalog
    cold path. Complete cached installations never need a Hub call here.
    This function runs entirely in a worker thread, including manifest IO.
    """
    with db.get_sessionmaker(db_path)() as session:
        rows = session.execute(sa.text("""
            SELECT p.plugin_id, p.digest, p.package_root
            FROM plugin_installation p
            WHERE p.org_id=COALESCE((SELECT org_id FROM users WHERE id=:user_id), '')
              AND p.owner_id=:user_id
        """), {"user_id": user_id}).all()
    defaults = [package for name, package in selectable_builtin_packages().items()
                if name in enabled_plugin_ids and name not in disabled_plugin_ids]
    needs_catalog = not rows
    for name, digest, root in rows:
        if name in disabled_plugin_ids or name in builtin_packages():
            continue
        if not root:
            needs_catalog = True
            continue
        try:
            package = Path(root)
            raw = read_manifest_bytes(package / "plugin.json", LIMITS.workflow_manifest_bytes)
            if raw is None:
                needs_catalog = True
            elif name in enabled_plugin_ids or read_plugin_display(raw).default_enabled:
                defaults.append((InstalledItem("plugins", name, digest, {}), package))
        except (OSError, ValueError):
            needs_catalog = True
            logger.warning("default plugin manifest unavailable: %s", name, exc_info=True)
    return defaults, needs_catalog
