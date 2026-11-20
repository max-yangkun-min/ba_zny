"""Move legacy store grouping into the full style's personal layout."""
import hashlib
import json
from datetime import datetime, timezone
from uuid import uuid4

from alembic import op
import sqlalchemy as sa

revision = "f4463a1b2c3d"
down_revision = "f4460a1b2c3d"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # The existing startup Alembic advisory lock serializes workers. Publish a
    # new immutable release only for missing store overrides; never rewrite old
    # releases or a user's explicit choice (including a disabled scoped layout).
    db = op.get_bind()
    users = db.execute(sa.text('SELECT user_id FROM user_preferences WHERE "key"=\'ui.nav_store_group\' AND value=\'true\' ORDER BY user_id')).scalars().all()
    for user in users:
        rows = db.execute(sa.text("""SELECT i.name,i.enabled,v.manifest,v.files
            FROM pack_install i JOIN pack_version v ON i.name=v.name AND i.version=v.version
            WHERE i.user_id=:user AND i.source='user' AND i.name IN ('my-layout.full','my-layout')
            ORDER BY i.name DESC"""), {"user": user}).mappings().all()
        previous = rows[0] if rows else None
        if previous and not previous["enabled"]:
            if previous["name"] == "my-layout.full":
                continue
            # A disabled legacy layout did not disable the independent grouping
            # preference. Keep grouping without reviving its old hidden items.
            previous = None
        manifest = json.loads(previous["manifest"]) if previous else {}
        layout = manifest.get("layout", [])
        if any((o.get("target") or o.get("component")) == "nav.store" for o in layout):
            continue
        version = str(uuid4())
        manifest.update(name="my-layout.full", version=version, title="我的小改动", layout=[*layout, {"op": "show", "target": "nav.store"}])
        raw = json.dumps(manifest, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        files = previous["files"] if previous else "{}"
        now = datetime.now(timezone.utc).isoformat()
        params = {"user": user, "version": version, "raw": raw, "files": files,
                  "digest": hashlib.sha256((raw + "\n" + files).encode()).hexdigest(), "now": now}
        db.execute(sa.text("""INSERT INTO pack_version(name,version,manifest,files,digest,author_user_id,created_at)
            VALUES('my-layout.full',:version,:raw,:files,:digest,:user,:now)"""), params)
        db.execute(sa.text("""INSERT INTO pack_install(user_id,name,version,enabled,source,updated_at)
            VALUES(:user,'my-layout.full',:version,true,'user',:now)
            ON CONFLICT(user_id,name) DO UPDATE SET version=excluded.version,updated_at=excluded.updated_at"""), params)


def downgrade() -> None:
    pass  # Keep personal choices and immutable releases on rollback.
