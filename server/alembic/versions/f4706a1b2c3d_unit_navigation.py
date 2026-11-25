"""Move the administrator navigation preference into the unit package."""

from __future__ import annotations

import hashlib
import json
import logging
import re
from datetime import UTC, datetime
from urllib.parse import urlsplit

import sqlalchemy as sa
from alembic import op

revision = "f4706a1b2c3d"
down_revision = "e74c92b1a603"
branch_labels = None
depends_on = None

_PLATFORM = "__platform__"
_KEY = "nav.runtime_config"
_BACKUP = "nav.runtime_config.backup"
_STATUS = "nav.migration_status"
_LOG = logging.getLogger("alembic.runtime.migration")
# Snapshot of the navigation and icon registries at the time of this migration.
_NATIVE = ("connectors", "skills", "knowledge", "apps", "factory", "group-chat")
_ICONS = frozenset(
    "code calendar sparkles folder book grid store wrench database file chart users globe rocket briefcase link".split()
)


def _string(row: dict, field: str) -> str:
    value = row.get(field)
    return value.strip() if isinstance(value, str) else ""


def _external_url(value: str) -> bool:
    if len(value) > 2048 or re.search(r"\s", value):
        return False
    try:
        parts = urlsplit(value.replace("{HOST}", "host.invalid"))
        host = parts.hostname or ""
        _ = parts.port
    except ValueError:
        return False
    if parts.scheme not in {"http", "https"} or not host or "%" in host:
        return False
    if re.fullmatch(r"[0-9]{1,3}(?:\.[0-9]{1,3}){3}", host):
        return all(int(piece) <= 255 for piece in host.split("."))
    return True


def _convert(raw: str) -> dict | None:
    try:
        decoded = json.loads(raw)
    except (ValueError, TypeError):
        return None
    tabs = decoded.get("tabs") if isinstance(decoded, dict) else None
    if not isinstance(tabs, list):
        return None
    seen, components, hidden, settings, moves = set(), [], [], [], []

    def position(component: str, operation: str) -> None:
        reference = {"after": moves[-1].get("target", moves[-1].get("component"))} if moves else {"first": True}
        target_key = "target" if operation == "move" else "component"
        moves.append({"op": operation, "region": "nav", target_key: component, **reference})

    for tab in tabs:
        if not isinstance(tab, dict):
            continue
        old_id = tab.get("id")
        if not isinstance(old_id, str) or not old_id or old_id in seen:
            continue
        seen.add(old_id)
        visible = tab.get("visible") is not False
        name = _string(tab, "name")
        icon = _string(tab, "icon")
        if icon not in _ICONS:
            icon = ""
        if old_id in _NATIVE:
            component = f"nav.{old_id}"
            mode = _string(tab, "open_mode")
            change = {"op": "set", "target": component}
            if name:
                change["title"] = name
            if icon:
                change["icon"] = icon
            if mode in {"panel", "window"}:
                change["open_mode"] = mode
            if len(change) > 2:
                settings.append(change)
            position(component, "move")
        else:
            url = _string(tab, "url")
            if not _external_url(url):
                continue
            # PR-A layouts in every layer may refer to this exact ID.
            component = f"admin-link.{old_id}"
            components.append({
                "id": component, "kind": "link", "title": name or "链接",
                "url": url, "open_mode": "window", "regions": ["nav"],
                **({"icon": icon} if icon else {}),
            })
            position(component, "add")
        if not visible:
            hidden.append(component)

    if not moves:
        return None
    for default in _NATIVE[:-1]:
        if default not in seen:
            position(f"nav.{default}", "move")
    return {
        "name": "unit", "kind": "unit", "version": "1", "title": "单位定制",
        "components": components, "layout": settings + moves, "locks": {"hidden": hidden},
    }


def _pop_field(document: dict, name: str, default):
    for key in document:
        if key.casefold() == name:
            return document.pop(key)
    return default


def _prior_layout(operations: list, unavailable_targets: set[str]) -> list:
    layout = []
    for operation in operations:
        fields = {key.casefold(): value for key, value in operation.items()}
        target = fields.get("target") or fields.get("component", "")
        # In PR-A, these direct operations were skipped. The unit now owns
        # the migrated links, so omit the old operations before combining them.
        if target not in unavailable_targets:
            layout.append(operation)
    return layout


def _merge_unit(original: dict, migrated: dict) -> dict:
    merged = original.copy()
    old_layout = _pop_field(merged, "layout", []) or []
    old_components = _pop_field(merged, "components", []) or []
    old_locks = _pop_field(merged, "locks", {}) or {}
    old_hidden = _pop_field(old_locks, "hidden", []) or []
    migrated_ids = {component["id"] for component in migrated["components"]}
    merged["components"] = migrated["components"] + [
        component for component in old_components
        if next((v for k, v in component.items() if k.casefold() == "id"), "") not in migrated_ids
    ]
    legacy_hidden = migrated["locks"]["hidden"]
    # Record the administrator order for the form, then remove hidden anchors
    # before the previous unit layout runs. Its operations see the PR-A base.
    merged["layout"] = (
        migrated["layout"]
        + [{"op": "hide", "target": target} for target in legacy_hidden]
        + _prior_layout(old_layout, migrated_ids.union(legacy_hidden))
    )
    merged["locks"] = {
        **old_locks, "hidden": list(dict.fromkeys(migrated["locks"]["hidden"] + old_hidden)),
    }
    return merged


def _preference(conn, key):
    return conn.execute(sa.text(
        'SELECT value FROM user_preferences WHERE user_id=:user AND "key"=:key'
    ), {"user": _PLATFORM, "key": key}).scalar_one_or_none()


def _insert_preference(conn, key, value):
    conn.execute(sa.text("""
        INSERT INTO user_preferences(user_id,"key",value) VALUES (:user,:key,:value)
        ON CONFLICT(user_id,"key") DO NOTHING
    """), {"user": _PLATFORM, "key": key, "value": value})


def _installation(conn):
    return conn.execute(sa.text("""
        SELECT i.version,i.enabled,v.manifest,v.files
        FROM pack_install i JOIN pack_version v ON v.name=i.name AND v.version=i.version
        WHERE i.user_id=:user AND i.name='unit'
    """), {"user": _PLATFORM}).one_or_none()


def _select_release(conn, version, enabled):
    if version is None:
        conn.execute(sa.text(
            "DELETE FROM pack_install WHERE user_id=:user AND name='unit'"
        ), {"user": _PLATFORM})
        return
    conn.execute(sa.text("""
        INSERT INTO pack_install(user_id,name,version,enabled,source,updated_at)
        VALUES (:user,'unit',:version,:enabled,'unit',:now)
        ON CONFLICT(user_id,name) DO UPDATE SET
            version=excluded.version,enabled=excluded.enabled,updated_at=excluded.updated_at
    """), {"user": _PLATFORM, "version": version, "enabled": enabled, "now": datetime.now(UTC).isoformat()})


def _save_status(conn, status):
    conn.execute(sa.text("""
        INSERT INTO user_preferences(user_id,"key",value) VALUES (:user,:key,:value)
        ON CONFLICT(user_id,"key") DO UPDATE SET value=excluded.value
    """), {"user": _PLATFORM, "key": _STATUS, "value": json.dumps(status)})


def _selection(installation):
    return None if installation is None else [installation.version, installation.enabled]


def upgrade() -> None:
    conn = op.get_bind()
    raw = _preference(conn, _KEY)
    if raw is None:
        return
    backup = _preference(conn, _BACKUP)
    if backup is not None and backup != raw:
        _LOG.warning("Keeping existing preference for user %s, key %s", _PLATFORM, _BACKUP)
    _insert_preference(conn, _BACKUP, raw)
    manifest = _convert(raw)
    fingerprint = hashlib.sha256(raw.encode()).hexdigest()
    previous = json.loads(_preference(conn, _STATUS) or "{}")
    existing = _installation(conn) if manifest is not None else None
    resume = previous.get("resume")
    if resume and previous["source"] == fingerprint and _selection(existing) == previous.get("previous"):
        # Neither the old navigation nor the PR-A unit selection changed during
        # rollback. Restore the exact PR-B selection, including later edits.
        _select_release(conn, *resume)
        del previous["resume"]
        _save_status(conn, previous)
        _LOG.info("Restored migrated unit selection %s", resume[0])
    elif previous:
        if resume or previous.get("source") != fingerprint:
            _LOG.warning("Keeping existing migration status for user %s, key %s", _PLATFORM, _STATUS)
    elif manifest is not None:
        files = "{}"
        outcome = "created"
        if existing:
            manifest = _merge_unit(json.loads(existing.manifest), manifest)
            files = existing.files
            outcome = "merged"
        versions = conn.execute(sa.text(
            "SELECT version FROM pack_version WHERE name='unit'"
        )).scalars()
        version = str(max((int(v) for v in versions if re.fullmatch(r"[0-9]{1,20}", v)), default=0) + 1)
        _pop_field(manifest, "version", "")
        manifest["version"] = version
        raw_manifest = json.dumps(manifest, ensure_ascii=False, separators=(",", ":"))
        conn.execute(sa.text("""
            INSERT INTO pack_version(name,version,manifest,files,digest,author_user_id,created_at)
            VALUES ('unit',:version,:manifest,:files,:digest,:user,:now)
        """), {
            "user": _PLATFORM, "version": version, "manifest": raw_manifest, "files": files,
            "now": datetime.now(UTC).isoformat(),
            "digest": hashlib.sha256((raw_manifest + "\n" + files).encode()).hexdigest(),
        })
        _select_release(conn, version, existing.enabled if existing else True)
        _save_status(conn, {
            "source": fingerprint, "outcome": outcome, "version": version, "previous": _selection(existing),
        })
        _LOG.info("Legacy navigation migrated to unit version %s (%s)", version, outcome)


def downgrade() -> None:
    conn = op.get_bind()
    raw = _preference(conn, _BACKUP)
    if raw is None:
        return
    status = json.loads(_preference(conn, _STATUS) or "{}")
    source = _preference(conn, _KEY)
    if status and status["source"] == hashlib.sha256((source if source is not None else raw).encode()).hexdigest():
        current = _installation(conn)
        if current and int(current.version) >= int(status["version"]):
            previous = status["previous"]
            can_restore = previous is None or conn.execute(sa.text(
                "SELECT 1 FROM pack_version WHERE name='unit' AND version=:version"
            ), {"version": previous[0]}).scalar_one_or_none() is not None
            if can_restore:
                # PR-A uses the restored navigation as a base. A migrated layout
                # applied over it could otherwise reorder the restored entries.
                status["resume"] = _selection(current)
                _select_release(conn, *(previous or [None, False]))
                _save_status(conn, status)
    _insert_preference(conn, _KEY, raw)
