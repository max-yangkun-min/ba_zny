"""Small platform-managed analytics store for published applications."""

from __future__ import annotations

import hashlib
import re
import secrets
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import sqlalchemy as sa
from blade_agent.host import db
from blade_agent.host.db_models import AppAnalyticsApp, AppAnalyticsEvent

_MAX_EVENTS = 20
_MAX_ROUTE_LENGTH = 256
_MAX_TITLE_LENGTH = 200
_MAX_EVENT_ID_LENGTH = 128
_MAX_VISITOR_ID_LENGTH = 256
_RETENTION_DAYS = 90
_MAX_EVENTS_PER_MINUTE = 1_000
_APP_ID_RE = re.compile(r"^[a-zA-Z0-9._:/-]{1,128}$")
_SERVICE_KEY_RE = re.compile(r"^[a-zA-Z0-9._:/-]{1,200}$")

# ensure_app() 的 service_url 参数专用哨兵——区分"调用方没传这个参数,保持原值
# 不动"和"调用方显式传了 None,就是要清空它"。默认值不能直接写 None,那样这两种
# 意图从函数签名上就分不清,`service_url or row.service_url` 这种写法会把
# "确实该清空"的 None 悄悄兜底回旧值(Codex review 指出的真实问题:mess_mode
# 下重新部署算不出 service_url 时传 None 想清掉过期地址,实际完全没生效,
# 短链代理会继续转发到上一次部署的旧端口)。
_UNSET_SERVICE_URL: Any = object()

# 对外域名 {product_name}-{short_id}.<域名> 里的 short_id：8 位小写 base36，主机名安全、
# 不暴露内部自增主键。域名标签大小写不敏感，统一小写避免歧义。
_SHORT_ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"
_SHORT_ID_LENGTH = 8
_SHORT_ID_RE = re.compile(r"^[0-9a-z]{%d}$" % _SHORT_ID_LENGTH)


def _generate_short_id() -> str:
    return "".join(secrets.choice(_SHORT_ID_ALPHABET) for _ in range(_SHORT_ID_LENGTH))


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat()


def _parse_time(value: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise AnalyticsValidationError("occurred_at must be ISO 8601") from exc
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _normalize_route(value: str) -> str:
    route = str(value or "/").strip()
    if not route.startswith("/"):
        route = "/" + route
    route = route.split("?", 1)[0].split("#", 1)[0]
    return route[:_MAX_ROUTE_LENGTH] or "/"


def _hash_visitor(app_id: str, visitor_id: str) -> str:
    return hashlib.sha256(f"{app_id}\0{visitor_id}".encode()).hexdigest()


class AnalyticsValidationError(ValueError):
    pass


class AnalyticsStore:
    def __init__(self, db_path: Path) -> None:
        self._db_path = db_path
        self._sessionmaker = db.get_sessionmaker(db_path)
        if db.is_sqlite(db_path):
            self._ensure_sqlite_legacy_columns()

    def _ensure_sqlite_legacy_columns(self) -> None:
        """老 sqlite 库缺 short_id 列时补上（PG 走 alembic）。create_all(checkfirst)
        只建缺失的表、不会给已存在的表加列，已经发布过应用的库必须在这里补，否则
        任何 select 都会报 no such column。"""
        engine = db.get_engine(self._db_path)
        with engine.begin() as conn:
            cols = {
                row[1]
                for row in conn.exec_driver_sql("PRAGMA table_info(app_analytics_apps)")
            }
            if not cols or "short_id" in cols:
                return  # 新建库(create_all 已含该列)或已补过
            conn.exec_driver_sql(
                "ALTER TABLE app_analytics_apps ADD COLUMN short_id TEXT"
            )
            conn.exec_driver_sql(
                "CREATE UNIQUE INDEX IF NOT EXISTS ix_app_analytics_apps_short_id "
                "ON app_analytics_apps (short_id)"
            )

    @staticmethod
    def validate_app_id(value: str) -> str:
        app_id = str(value or "").strip()
        if not _APP_ID_RE.fullmatch(app_id):
            raise AnalyticsValidationError("invalid app_id")
        return app_id

    @staticmethod
    def _validate_service_key(value: str) -> str:
        service_key = str(value or "").strip()
        if not _SERVICE_KEY_RE.fullmatch(service_key):
            raise AnalyticsValidationError("invalid service_key")
        return service_key

    def ensure_app(
        self,
        *,
        service_key: str,
        owner_id: str,
        deployment_id: str | None = None,
        name: str = "",
        app_name: str = "",
        session_id: str | None = None,
        service_url: str | None = _UNSET_SERVICE_URL,
        status: str = "",
        enabled: bool = True,
    ) -> str:
        """Create once by immutable managed-service identity, then update in place.

        ``app_name`` 跟着每次调用刷新,不再写死不可覆盖(Codex review #1729
        指出的真问题:曾经因为 app_name 是智能体自选、要防止漂移而做成写一次
        不可改,但这次改动之后 app_name 恒等于软件工厂项目自己的 name,不再是
        智能体自选值——项目改名后 blade-os 那边的 title 会跟着刷新，这里如果
        还是写死第一次的值,`list_apps()` 渲染已发布应用列表时用的正是这个
        字段(`analytics.app_name or analytics.name`),会导致改名之后列表卡片
        永远显示旧名字，跟其它地方都已经改过来的新名字对不上)。"""
        service_key = self._validate_service_key(service_key)
        owner_id = str(owner_id)
        now = _iso(_now())
        with self._sessionmaker() as session:
            row = session.scalar(
                sa.select(AppAnalyticsApp).where(AppAnalyticsApp.service_key == service_key)
            )
            if row is None:
                app_id = f"app_{secrets.token_hex(12)}"
                row = AppAnalyticsApp(
                    app_id=app_id,
                    service_key=service_key,
                    short_id=self._allocate_short_id(session),
                    owner_id=owner_id,
                    session_id=session_id,
                    app_name=app_name[:200],
                    name=name[:200],
                    deployment_id=deployment_id,
                    service_url=None if service_url is _UNSET_SERVICE_URL else service_url,
                    status=status[:64],
                    created_at=now,
                    updated_at=now,
                    enabled=enabled,
                )
                session.add(row)
            else:
                if str(row.owner_id) != owner_id:
                    raise PermissionError("应用统计归属不匹配")
                app_id = str(row.app_id)
                # short_id 一旦分配就固化(对外访问地址不能因重新发布而变);老库该列为空
                # 时补一个,补完同样固化。
                row_short_id = getattr(row, "short_id", None)
                short_id = str(row_short_id) if row_short_id else self._allocate_short_id(session)
                session.execute(
                    sa.update(AppAnalyticsApp)
                    .where(AppAnalyticsApp.app_id == app_id)
                    .values(
                        name=name[:200] or str(row.name),
                        app_name=app_name[:200] or str(row.app_name),
                        short_id=short_id,
                        session_id=session_id or row.session_id,
                        deployment_id=deployment_id or (str(row.deployment_id) if row.deployment_id is not None else None),
                        service_url=row.service_url if service_url is _UNSET_SERVICE_URL else service_url,
                        status=status[:64] or str(row.status),
                        enabled=enabled,
                        updated_at=now,
                    )
                )
            session.commit()
            return app_id

    def register_app(
        self,
        *,
        app_id: str,
        owner_id: str,
        deployment_id: str | None = None,
        name: str = "",
        service_key: str | None = None,
        app_name: str = "",
        session_id: str | None = None,
        service_url: str | None = None,
        status: str = "",
        enabled: bool = True,
    ) -> None:
        """Explicit registration retained for imports, tests, and backfills."""
        app_id = self.validate_app_id(app_id)
        now = _iso(_now())
        with self._sessionmaker() as session:
            row = session.get(AppAnalyticsApp, app_id)
            if row is None:
                session.add(
                    AppAnalyticsApp(
                        app_id=app_id,
                        service_key=(self._validate_service_key(service_key) if service_key else None),
                        owner_id=str(owner_id),
                        session_id=session_id,
                        app_name=app_name[:200],
                        name=name[:200],
                        deployment_id=deployment_id,
                        service_url=service_url,
                        status=status[:64],
                        created_at=now,
                        updated_at=now,
                        enabled=enabled,
                    )
                )
            else:
                if str(row.owner_id) != str(owner_id):
                    raise PermissionError("应用统计归属不匹配")
                values: dict[str, object] = {
                    "name": name[:200] or str(row.name),
                    "app_name": str(row.app_name) or app_name[:200],
                    "session_id": session_id or row.session_id,
                    "deployment_id": deployment_id or (str(row.deployment_id) if row.deployment_id is not None else None),
                    "service_url": service_url or row.service_url,
                    "status": status[:64] or str(row.status),
                    "enabled": enabled,
                    "updated_at": now,
                }
                if service_key:
                    values["service_key"] = self._validate_service_key(service_key)
                session.execute(
                    sa.update(AppAnalyticsApp)
                    .where(AppAnalyticsApp.app_id == app_id)
                    .values(**values)
                )
            session.commit()

    def update_deployment_state(
        self,
        *,
        service_key: str,
        owner_id: str,
        deployment_id: str | None = None,
        service_url: str | None = _UNSET_SERVICE_URL,
        status: str = "",
        expected_updated_at: str | None = None,
    ) -> bool:
        """Refresh deployment metadata without changing analytics ingestion state.

        When ``expected_updated_at`` is provided, the update is rejected if a
        concurrent deploy/delete changed the lifecycle row after it was read.

        ``service_url``：不传（默认哨兵）就保持原值；显式传 ``None`` 就清空——
        跟 ``ensure_app`` 同一个道理，调用方（状态轮询）确实算出"这次探测不到
        任何可用地址"时传 None 必须真的生效，不能被 ``service_url or row.service_url``
        悄悄兜底回旧值，不然应用状态已经变成 running、可实际上短链代理还在转发
        给上一次部署、可能已经被回收/重新分配的旧端口（Codex review 指出的
        真实问题）。"""
        service_key = self._validate_service_key(service_key)
        now = _iso(_now())
        with self._sessionmaker() as session:
            row = session.scalar(
                sa.select(AppAnalyticsApp).where(AppAnalyticsApp.service_key == service_key)
            )
            if row is None:
                return False
            if str(row.owner_id) != str(owner_id):
                raise PermissionError("应用统计归属不匹配")
            conditions = [AppAnalyticsApp.app_id == str(row.app_id)]
            if expected_updated_at is not None:
                conditions.append(AppAnalyticsApp.updated_at == expected_updated_at)
            result = session.execute(
                sa.update(AppAnalyticsApp)
                .where(*conditions)
                .values(
                    deployment_id=deployment_id or row.deployment_id,
                    service_url=row.service_url if service_url is _UNSET_SERVICE_URL else service_url,
                    status=status[:64] or str(row.status),
                    enabled=bool(row.enabled),
                    updated_at=now,
                )
            )
            session.commit()
            return int(getattr(result, "rowcount", 0) or 0) == 1

    def disable_app(self, *, service_key: str, owner_id: str) -> None:
        """Stop public ingestion without deleting existing analytics history."""
        self._set_disabled(service_key=service_key, owner_id=owner_id, status=None)

    def mark_deleted(self, *, service_key: str, owner_id: str) -> None:
        """Record confirmed remote deletion and stop ingestion atomically."""
        self._set_disabled(service_key=service_key, owner_id=owner_id, status="deleted")

    def mark_deleted_if_unchanged(
        self,
        *,
        service_key: str,
        owner_id: str,
        expected_updated_at: str,
    ) -> bool:
        """Persist absence only if no deploy/finalization changed this snapshot."""
        service_key = self._validate_service_key(service_key)
        now = _iso(_now())
        with self._sessionmaker() as session:
            result = session.execute(
                sa.update(AppAnalyticsApp)
                .where(
                    AppAnalyticsApp.service_key == service_key,
                    AppAnalyticsApp.owner_id == str(owner_id),
                    AppAnalyticsApp.updated_at == expected_updated_at,
                )
                .values(enabled=False, status="deleted", updated_at=now)
            )
            session.commit()
            return int(getattr(result, "rowcount", 0) or 0) == 1

    def _set_disabled(
        self, *, service_key: str, owner_id: str, status: str | None
    ) -> None:
        service_key = self._validate_service_key(service_key)
        now = _iso(_now())
        with self._sessionmaker() as session:
            row = session.scalar(
                sa.select(AppAnalyticsApp).where(AppAnalyticsApp.service_key == service_key)
            )
            if row is None:
                return
            if str(row.owner_id) != str(owner_id):
                raise PermissionError("应用统计归属不匹配")
            values: dict[str, object] = {"enabled": False, "updated_at": now}
            if status is not None:
                values["status"] = status
            session.execute(
                sa.update(AppAnalyticsApp)
                .where(AppAnalyticsApp.app_id == str(row.app_id))
                .values(**values)
            )
            session.commit()

    def list_owned_apps(self, owner_id: str) -> list[dict[str, Any]]:
        with self._sessionmaker() as session:
            rows = session.execute(
                sa.select(
                    AppAnalyticsApp.app_id,
                    AppAnalyticsApp.service_key,
                    AppAnalyticsApp.short_id,
                    AppAnalyticsApp.session_id,
                    AppAnalyticsApp.app_name,
                    AppAnalyticsApp.name,
                    AppAnalyticsApp.deployment_id,
                    AppAnalyticsApp.service_url,
                    AppAnalyticsApp.status,
                    AppAnalyticsApp.created_at,
                    AppAnalyticsApp.updated_at,
                    AppAnalyticsApp.enabled,
                )
                .where(AppAnalyticsApp.owner_id == str(owner_id))
                .order_by(AppAnalyticsApp.created_at.desc())
            ).all()
        return [
            {
                "analytics_app_id": str(row.app_id),
                "service_key": str(row.service_key) if row.service_key is not None else "",
                "short_id": str(row.short_id) if row.short_id is not None else "",
                "session_id": str(row.session_id) if row.session_id is not None else "",
                "app_name": str(row.app_name),
                "name": str(row.name),
                "deployment_id": str(row.deployment_id) if row.deployment_id is not None else "",
                "service_url": str(row.service_url) if row.service_url is not None else "",
                "status": str(row.status),
                "created_at": str(row.created_at),
                "updated_at": str(row.updated_at),
                "enabled": bool(row.enabled),
            }
            for row in rows
        ]

    def _allocate_short_id(self, session: Any) -> str:
        """分配一个当前未被占用的 short_id。8 位 base36 撞车概率极低,循环几次足够;
        真撞上唯一约束还会兜底(建行时报错重来)。"""
        for _ in range(8):
            candidate = _generate_short_id()
            exists = session.scalar(
                sa.select(AppAnalyticsApp.app_id).where(
                    AppAnalyticsApp.short_id == candidate
                )
            )
            if exists is None:
                return candidate
        return _generate_short_id()

    def get_app_by_short_id(self, short_id: str) -> dict[str, Any] | None:
        """按对外域名里的 short_id 找已发布应用(不做归属校验——一期任意登录用户可访问)。
        只返回仍在线的应用;发布路由只看部署状态,status=running 即可访问。
        enabled 是统计/展示等上层维度,不决定对外域名是否能反代。"""
        row = self.get_app_record_by_short_id(short_id)
        if row is None or row["status"] != "running":
            return None
        return row

    def get_app_record_by_short_id(self, short_id: str) -> dict[str, Any] | None:
        """按 short_id 返回发布登记行,不按运行状态过滤。用于代理入口刷新 stale 状态。"""
        short_id = str(short_id or "").strip().lower()
        if not _SHORT_ID_RE.fullmatch(short_id):
            return None
        with self._sessionmaker() as session:
            row = session.scalar(
                sa.select(AppAnalyticsApp).where(AppAnalyticsApp.short_id == short_id)
            )
            if row is None:
                return None
            return {
                "analytics_app_id": str(row.app_id),
                "service_key": str(row.service_key) if row.service_key is not None else "",
                "short_id": short_id,
                "owner_id": str(row.owner_id),
                "service_url": str(row.service_url) if row.service_url is not None else "",
                "status": str(row.status),
            }

    def get_by_service_key(self, service_key: str, owner_id: str) -> AppAnalyticsApp | None:
        service_key = self._validate_service_key(service_key)
        with self._sessionmaker() as session:
            row = session.scalar(
                sa.select(AppAnalyticsApp).where(AppAnalyticsApp.service_key == service_key)
            )
            if row is None:
                return None
            if str(row.owner_id) != str(owner_id):
                raise PermissionError("应用统计归属不匹配")
            session.expunge(row)
            return row

    def ingest(self, events: list[dict[str, Any]]) -> dict[str, int]:
        if not events or len(events) > _MAX_EVENTS:
            raise AnalyticsValidationError(f"events must contain 1-{_MAX_EVENTS} items")
        accepted = 0
        duplicates = 0
        now = _now()
        app_event_counts: dict[str, int] = {}
        for raw in events:
            app_id = self.validate_app_id(str(raw.get("app_id") or ""))
            app_event_counts[app_id] = app_event_counts.get(app_id, 0) + 1
        with self._sessionmaker() as session:
            for app_id, incoming_count in app_event_counts.items():
                recent_count = session.scalar(
                    sa.select(sa.func.count(AppAnalyticsEvent.event_id)).where(
                        AppAnalyticsEvent.app_id == app_id,
                        AppAnalyticsEvent.received_at >= _iso(now - timedelta(minutes=1)),
                    )
                )
                if int(recent_count or 0) + incoming_count > _MAX_EVENTS_PER_MINUTE:
                    raise AnalyticsValidationError("analytics rate limit exceeded")
            for raw in events:
                event_id = str(raw.get("event_id") or "").strip()
                app_id = self.validate_app_id(str(raw.get("app_id") or ""))
                event_type = str(raw.get("type") or "").strip()
                visitor_id = str(raw.get("visitor_id") or "").strip()
                if not event_id or len(event_id) > _MAX_EVENT_ID_LENGTH:
                    raise AnalyticsValidationError("invalid event_id")
                if event_type != "page_view":
                    raise AnalyticsValidationError("unsupported analytics event")
                if not visitor_id or len(visitor_id) > _MAX_VISITOR_ID_LENGTH:
                    raise AnalyticsValidationError("invalid visitor_id")
                occurred_at = _parse_time(str(raw.get("occurred_at") or ""))
                if occurred_at < now - timedelta(days=7) or occurred_at > now + timedelta(minutes=10):
                    raise AnalyticsValidationError("occurred_at is outside the accepted window")
                raw_page = raw.get("page")
                page: dict[str, Any] = raw_page if isinstance(raw_page, dict) else {}
                route = _normalize_route(str(page.get("path") or "/"))
                title = str(page.get("title") or "").replace("\x00", "")[:_MAX_TITLE_LENGTH]
                deployment_id = str(raw.get("deployment_id") or "")[:128] or None
                existing = session.get(AppAnalyticsEvent, event_id)
                if existing is not None:
                    if str(existing.app_id) != app_id:
                        raise AnalyticsValidationError("event_id belongs to another app")
                    duplicates += 1
                    continue
                app = session.get(AppAnalyticsApp, app_id)
                if app is None or app.enabled is not True:
                    raise AnalyticsValidationError("unknown analytics app")
                stored_deployment_id = (
                    str(app.deployment_id) if app.deployment_id is not None else None
                )
                if deployment_id and stored_deployment_id and deployment_id != stored_deployment_id:
                    raise AnalyticsValidationError("deployment does not belong to app")
                session.add(
                    AppAnalyticsEvent(
                        event_id=event_id,
                        app_id=app_id,
                        deployment_id=deployment_id or stored_deployment_id,
                        event_type=event_type,
                        route=route,
                        title=title,
                        visitor_hash=_hash_visitor(app_id, visitor_id),
                        occurred_at=_iso(occurred_at),
                        received_at=_iso(now),
                    )
                )
                accepted += 1
            session.commit()
        return {"accepted": accepted, "duplicates": duplicates}

    def assert_owner(self, app_id: str, owner_id: str) -> None:
        app_id = self.validate_app_id(app_id)
        with self._sessionmaker() as session:
            row = session.get(AppAnalyticsApp, app_id)
            if row is None or str(row.owner_id) != str(owner_id):
                raise PermissionError("无权查看该应用统计")

    def summary(self, app_id: str, owner_id: str) -> dict[str, Any]:
        self.assert_owner(app_id, owner_id)
        cutoff = _iso(_now() - timedelta(days=_RETENTION_DAYS))
        with self._sessionmaker() as session:
            row = session.execute(
                sa.select(
                    sa.func.count(AppAnalyticsEvent.event_id),
                    sa.func.count(sa.distinct(AppAnalyticsEvent.visitor_hash)),
                    sa.func.min(AppAnalyticsEvent.occurred_at),
                    sa.func.max(AppAnalyticsEvent.occurred_at),
                ).where(
                    AppAnalyticsEvent.app_id == app_id,
                    AppAnalyticsEvent.occurred_at >= cutoff,
                )
            ).one()
        return {
            "app_id": app_id,
            "period_days": _RETENTION_DAYS,
            "page_views": int(row[0] or 0),
            "visitors": int(row[1] or 0),
            "first_seen_at": row[2],
            "last_seen_at": row[3],
        }

    def timeseries(self, app_id: str, owner_id: str, *, days: int = 7) -> dict[str, Any]:
        self.assert_owner(app_id, owner_id)
        days = max(1, min(int(days), _RETENTION_DAYS))
        cutoff = _iso(_now() - timedelta(days=days))
        with self._sessionmaker() as session:
            rows = session.execute(
                sa.select(AppAnalyticsEvent.occurred_at, AppAnalyticsEvent.visitor_hash)
                .where(
                    AppAnalyticsEvent.app_id == app_id,
                    AppAnalyticsEvent.occurred_at >= cutoff,
                )
                .order_by(AppAnalyticsEvent.occurred_at.asc())
            ).all()
        grouped: dict[str, dict[str, Any]] = {}
        for occurred_at, visitor_hash in rows:
            day = str(occurred_at)[:10]
            item = grouped.setdefault(day, {"date": day, "page_views": 0, "visitors": set()})
            item["page_views"] += 1
            item["visitors"].add(visitor_hash)
        items = [
            {"date": day, "page_views": item["page_views"], "visitors": len(item["visitors"])}
            for day, item in sorted(grouped.items())
        ]
        return {"app_id": app_id, "days": days, "items": items}

    def cleanup_expired(self, *, now: datetime | None = None) -> int:
        cutoff = _iso((now or _now()) - timedelta(days=_RETENTION_DAYS))
        with self._sessionmaker() as session:
            result = session.execute(
                sa.delete(AppAnalyticsEvent).where(AppAnalyticsEvent.occurred_at < cutoff)
            )
            session.commit()
            return int(getattr(result, "rowcount", 0) or 0)
