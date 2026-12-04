"""One-time default selection for newly created, owned conversations.

Callers choose which creation flows support account plugins. Restores, imports and
special-purpose sessions must not run this on existing conversations.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import TYPE_CHECKING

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
DEFAULT_PLUGIN_TIMEOUT = 3.0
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
    """Await normal activation of locally cached selections within one budget.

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
            plugins = await asyncio.to_thread(
                read_default_plugins, db_path, user_id, enabled_plugin_ids, disabled_plugin_ids
            )
            await asyncio.gather(
                *(activate(item, package) for item, package in plugins),
                return_exceptions=True,
            )
        except Exception:
            # Defaults are best effort after the session has already been created.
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
) -> list[tuple[InstalledItem, Path]]:
    """Read defaults and explicit selections from local packages in a worker thread."""
    with db.get_sessionmaker(db_path)() as session:
        rows = session.execute(sa.text("""
            SELECT p.plugin_id, p.digest, p.package_root
            FROM plugin_installation p
            WHERE p.org_id=COALESCE((SELECT org_id FROM users WHERE id=:user_id), '')
              AND p.owner_id=:user_id
        """), {"user_id": user_id}).all()
    defaults = [package for name, package in selectable_builtin_packages().items()
                if name in enabled_plugin_ids and name not in disabled_plugin_ids]
    for name, digest, root in rows:
        if not root or name in disabled_plugin_ids or name in builtin_packages():
            continue
        try:
            package = Path(root)
            raw = read_manifest_bytes(package / "plugin.json", LIMITS.workflow_manifest_bytes)
            if raw is not None and (name in enabled_plugin_ids or read_plugin_display(raw).default_enabled):
                defaults.append((InstalledItem("plugins", name, digest, {}), package))
        except (OSError, ValueError):
            logger.warning("default plugin manifest unavailable: %s", name, exc_info=True)
    return defaults
