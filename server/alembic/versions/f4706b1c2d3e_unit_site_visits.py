"""Move the legacy visit display setting into the unit entry configuration."""

from __future__ import annotations

import hashlib
import json
import logging
from datetime import UTC, datetime

import sqlalchemy as sa
from alembic import op

revision = "f4706b1c2d3e"
down_revision = "f4706a1b2c3d"
branch_labels = None
depends_on = None

_PLATFORM = "__platform__"
_KEY = "site_visits.runtime_config"
_BACKUP = "site_visits.runtime_config.backup"
_STATE = "site_visits.migration_status"
_BADGE = "sidebar.visits"
_LOG = logging.getLogger("alembic.runtime.migration")


def _read_preference(conn, key):
    return conn.execute(sa.text(
        'SELECT value FROM user_preferences WHERE user_id=:user AND "key"=:key'
    ), {"user": _PLATFORM, "key": key}).scalar_one_or_none()


def _insert_preference(conn, key, value):
    conn.execute(sa.text("""
        INSERT INTO user_preferences(user_id,"key",value) VALUES (:user,:key,:value)
        ON CONFLICT(user_id,"key") DO NOTHING
    """), {"user": _PLATFORM, "key": key, "value": value})


def _select_version(conn, version, enabled):
    conn.execute(sa.text("""
        INSERT INTO pack_install(user_id,name,version,enabled,source,updated_at)
        VALUES (:user,'unit',:version,:enabled,'unit',:now)
        ON CONFLICT(user_id,name) DO UPDATE SET version=excluded.version,
            enabled=excluded.enabled,updated_at=excluded.updated_at
    """), {"user": _PLATFORM, "version": version, "enabled": enabled, "now": datetime.now(UTC).isoformat()})


def _enable_badge(conn):
    installation = conn.execute(sa.text("""
        SELECT i.version,i.enabled,v.manifest,v.files
        FROM pack_install i JOIN pack_version v ON v.name=i.name AND v.version=i.version
        WHERE i.user_id=:user AND i.name='unit'
    """), {"user": _PLATFORM}).one_or_none()
    manifest = (
        json.loads(installation.manifest) if installation else
        {"name": "unit", "kind": "unit", "title": "单位设置"}
    )
    keys = {key.casefold(): key for key in manifest}
    layout = manifest.get(keys.get("layout", "layout")) or []
    locks = manifest.get(keys.get("locks", "locks")) or {}
    hidden = next((value for key, value in locks.items() if key.casefold() == "hidden"), [])
    if _BADGE in (hidden or []) or any(
        entry.get("op") in {"hide", "show", "add", "move"}
        and _BADGE in (entry.get("target"), entry.get("component"))
        for entry in ({key.casefold(): value for key, value in row.items()} for row in layout)
    ):
        return
    if _read_preference(conn, _STATE) is not None:
        _LOG.warning("Keeping existing migration status for user %s, key %s", _PLATFORM, _STATE)
        return
    manifest.pop(keys.get("layout", "layout"), None)
    manifest.pop(keys.get("version", "version"), None)
    manifest["layout"] = [*layout, {"op": "show", "target": _BADGE}]
    versions = conn.execute(sa.text("SELECT version FROM pack_version WHERE name='unit'")).scalars()
    version = str(max((int(value) for value in versions if value.isdecimal() and len(value) <= 20), default=0) + 1)
    manifest["version"] = version
    raw = json.dumps(manifest, ensure_ascii=False, separators=(",", ":"))
    files = installation.files if installation else "{}"
    conn.execute(sa.text("""
        INSERT INTO pack_version(name,version,manifest,files,digest,author_user_id,created_at)
        VALUES ('unit',:version,:manifest,:files,:digest,:user,:now)
    """), {
        "user": _PLATFORM, "version": version, "manifest": raw, "files": files,
        "digest": hashlib.sha256((raw + "\n" + files).encode()).hexdigest(), "now": datetime.now(UTC).isoformat(),
    })
    _select_version(conn, version, installation.enabled if installation else True)
    previous = [installation.version, installation.enabled] if installation else None
    _insert_preference(conn, _STATE, json.dumps([version, previous]))


def upgrade() -> None:
    conn = op.get_bind()
    raw = _read_preference(conn, _KEY)
    if raw is None:
        return
    backup = _read_preference(conn, _BACKUP)
    if backup is not None and backup != raw:
        _LOG.warning("Keeping existing preference for user %s, key %s", _PLATFORM, _BACKUP)
    _insert_preference(conn, _BACKUP, raw)
    try:
        config = json.loads(raw)
    except (TypeError, ValueError):
        config = None
    if isinstance(config, dict) and config.get("visible") is True:
        _enable_badge(conn)


def downgrade() -> None:
    conn = op.get_bind()
    state = _read_preference(conn, _STATE)
    if state is not None:
        published, previous = json.loads(state)
        current = conn.execute(sa.text(
            "SELECT version FROM pack_install WHERE user_id=:user AND name='unit'"
        ), {"user": _PLATFORM}).scalar_one_or_none()
        if current == published:
            if previous is None:
                conn.execute(sa.text(
                    "DELETE FROM pack_install WHERE user_id=:user AND name='unit'"
                ), {"user": _PLATFORM})
            elif conn.execute(sa.text(
                "SELECT 1 FROM pack_version WHERE name='unit' AND version=:version"
            ), {"version": previous[0]}).scalar_one_or_none() is not None:
                _select_version(conn, *previous)
        conn.execute(sa.text(
            'DELETE FROM user_preferences WHERE user_id=:user AND "key"=:key'
        ), {"user": _PLATFORM, "key": _STATE})
    raw = _read_preference(conn, _BACKUP)
    if raw is not None:
        _insert_preference(conn, _KEY, raw)
