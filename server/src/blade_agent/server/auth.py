"""User store and authenticated user model — SQLAlchemy ORM 版。

SQLite 默认(与旧行为一致);配 ``BLADE_AGENT_DATABASE_URL`` 后可切 PostgreSQL，
schema 由 Alembic(``server/alembic/``)管理。对外方法签名与旧的裸 sqlite3 版本
保持一致，调用方(deps.py / auth_setup.py 等)零改动。
"""

from __future__ import annotations

import json
import re
import secrets
import sqlite3
import threading
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Literal, cast

import sqlalchemy as sa
from pydantic import BaseModel
from sqlalchemy import event
from sqlalchemy.exc import DBAPIError, IntegrityError, TimeoutError as PoolTimeout
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from . import db
from .db_models import (
    AuthUser,
    Base,
    OAuthAccount,
    UserAdmin,
    UserBizRoleWhitelist,
    UserEnvBucket,
    UserProfile,
    UserPreference,
    PendingChatMessage,
)
from .oauth.models import OAuthUserInfo

_UNSET = object()


class _OAuthBindingRace(ValueError):
    """Another transaction installed this identity after our initial read."""


class UserProvisionBusy(Exception):
    """A competing writer exhausted the bounded database budget."""


# 哨兵 user_id：平台级环境变量桶的归属（所有真实 user_id 为 UUID，不会撞）。
# 平台桶在合并优先级中位于最低，能被用户 global / skill 桶 / runtime_env 等覆盖。
PLATFORM_USER_ID = "__platform__"
_PLATFORM_ADMIN_ROLES = frozenset({"admin", "superadmin"})
# 运维显式授予的来源：BO 的表态管不着它们
_EXPLICIT_ADMIN_SOURCES = frozenset({"env", "manual"})


def _claim_value(claims: Any, key: str) -> Any:
    keys = (key, "isAdmin") if key == "is_admin" else (key,)
    if isinstance(claims, dict):
        for claim_key in keys:
            value = claims.get(claim_key)
            if value is not None:
                return value
        properties = claims.get("properties")
        if isinstance(properties, dict):
            for claim_key in keys:
                value = properties.get(claim_key)
                if value is not None:
                    return value
        return None
    for claim_key in keys:
        value = getattr(claims, claim_key, None)
        if value is not None:
            return value
    properties = getattr(claims, "properties", None)
    if isinstance(properties, dict):
        for claim_key in keys:
            value = properties.get(claim_key)
            if value is not None:
                return value
    extra = getattr(claims, "model_extra", None)
    if isinstance(extra, dict):
        for claim_key in keys:
            value = extra.get(claim_key)
            if value is not None:
                return value
    return None


def is_platform_admin_claims(claims: Any) -> bool:
    """Return whether BO explicitly declares this identity as an administrator."""
    if _claim_value(claims, "is_admin") is True:
        return True

    role = _claim_value(claims, "role")
    if isinstance(role, str) and role.strip().lower() in _PLATFORM_ADMIN_ROLES:
        return True

    roles = _claim_value(claims, "roles")
    if isinstance(roles, str):
        role_items: list[Any] = [item for item in re.split(r"[,\s]+", roles) if item]
    elif isinstance(roles, (list, tuple, set, frozenset)):
        role_items = list(roles)
    else:
        role_items = []
    for item in role_items:
        if isinstance(item, str):
            name = item
        elif isinstance(item, dict):
            name = next(
                (str(item[key]) for key in ("name", "role", "id", "code") if item.get(key)),
                "",
            )
        else:
            name = str(getattr(item, "name", "") or getattr(item, "role", ""))
        if name.strip().lower() in _PLATFORM_ADMIN_ROLES:
            return True
    return False


def platform_admin_claim(claims: Any) -> bool | None:
    """BO 对这个身份的表态：True=管理员，False=普通用户，None=没表态。

    三态必须分开：mock 登录的 claims 里根本没有 is_admin/role，压成 False 会让
    「BO 明说不是管理员」和「没人说过」走同一条路，本地开发就再也产不出管理员。

    判「有没有表态」只认真正带信息的值：``auth_setup`` 组装 claims 时会把 SDK 的
    ``CasdoorClaims.roles`` 原样带上，而它缺省就是 ``[]``——空列表按「表态」算的话
    三态立刻退化回两态。
    """
    if is_platform_admin_claims(claims):
        return True
    if _claim_value(claims, "is_admin") is not None:
        return False
    if _claim_value(claims, "role") or _claim_value(claims, "roles"):
        return False
    return None


def claims_to_dict(claims: Any) -> dict[str, Any]:
    """把 SDK 的 ``CasdoorClaims`` 摊成 BA 内部统一的 claims 形状。

    只允许有这一份：cookie/JWT 与 v3 PAT 两条认证链路都要带出同样的字段，否则
    「管理员是谁」在两条链路上会得出不同结论。
    """
    roles = _claim_value(claims, "roles")
    # CasdoorClaims normalizes the provider's singular `role` into `roles`,
    # but accepting both shapes here also covers central-session/PAT payloads
    # returned by older blade-oauth versions.
    role = _claim_value(claims, "role")
    if role is None and isinstance(roles, (list, tuple)) and roles:
        role = roles[0]
    return {
        "sub": _claim_value(claims, "sub"),
        "email": _claim_value(claims, "email"),
        "name": _claim_value(claims, "name"),
        "preferred_username": _claim_value(claims, "preferred_username"),
        "role": role,
        "roles": roles,
        "is_admin": _claim_value(claims, "is_admin"),
        "permissions": _claim_value(claims, "permissions"),
        "properties": _claim_value(claims, "properties"),
    }


class User(BaseModel):
    id: str
    username: str
    avatar_url: str | None = None
    display_name: str | None = None
    org_id: str = ""  # 组织归属，从 bo 同步；空串=未归属
    created_at: datetime


@dataclass(frozen=True)
class AuthenticatedUser:
    user_id: str
    username: str
    avatar_url: str | None
    auth_type: Literal["casdoor"] = "casdoor"
    token: str = ""
    claims: dict[str, Any] | None = None
    # API Key 认证的请求拿不到 BO 的 admin claims，管理员判定只能只读，见 resolve_admin
    via_api_key: bool = False


def resolve_admin(user_db: UserDB, auth: AuthenticatedUser) -> bool:
    """所有管理员网关的唯一判定入口——判定规则只允许有这一份。"""
    claims = auth.claims if isinstance(auth.claims, dict) else {}
    return user_db.ensure_admin_from_env_or_bootstrap(
        auth.user_id,
        email=str(claims.get("email") or ""),
        platform_admin=platform_admin_claim(auth.claims),
        # API Key 请求带不出 BO 的表态：能读不能兜底提权，否则表空时任何一个
        # 普通用户拿自己的 key 打一次管理接口，就把自己写成了管理员。
        allow_bootstrap=not auth.via_api_key,
    )


@dataclass(frozen=True)
class OAuthProvisionResult:
    user: User
    was_created: bool


@dataclass(frozen=True)
class UserProfileRecord:
    work_identity: list[str] = field(default_factory=list)
    primary_goal: list[str] = field(default_factory=list)
    coding_experience: str | None = None
    result_preference: str | None = None
    response_effort: int = 5
    onboarding_handled: bool = False
    updated_at: datetime | None = None


class UserDB:
    """SQLite/PostgreSQL 通用的用户存储（ORM）。与 sessions 共用同一个物理库。"""

    def __init__(self, db_path: Path, conn: sqlite3.Connection | None = None) -> None:
        self._db_path = db_path
        self._admin_bootstrap_lock = threading.Lock()
        self._provision_budget_seconds = 0.5
        if conn is not None:
            # 测试专用路径：调用方注入了独立连接（通常是 ``:memory:``），与共享
            # engine 缓存完全隔离——db_path 在这个分支只作展示用，不参与 URL
            # 解析（多个测试可共用同一个 db_path 常量而互不串数据）。
            engine = sa.create_engine(
                "sqlite://", creator=lambda: conn, poolclass=StaticPool, future=True
            )
            Base.metadata.create_all(engine, checkfirst=True)
            self._sessionmaker = sessionmaker(
                bind=engine, autoflush=False, expire_on_commit=False, future=True
            )
        else:
            self._sessionmaker = db.get_sessionmaker(db_path)
            if db.is_sqlite(db_path):
                self._ensure_sqlite_legacy_columns()

    def _session(self) -> Session:
        return self._sessionmaker()

    def set_provision_budget_seconds(self, seconds: float) -> None:
        """Override the bounded user-write budget for an isolated caller."""
        if seconds <= 0:
            raise ValueError("user transaction budget must be positive")
        self._provision_budget_seconds = seconds

    def enqueue_chat_message(self, session_id: str, message: str) -> int:
        """Persist one prompt queue entry and return its stable id."""
        row = PendingChatMessage(
            session_id=session_id,
            message=message,
            created_at=datetime.now(timezone.utc).isoformat(),
        )
        with self._session() as session:
            session.add(row)
            session.commit()
            session.refresh(row)
            return int(cast(int, row.id))

    def drain_chat_messages(self, session_id: str) -> list[str]:
        """Atomically claim and remove queued prompts in FIFO order."""
        with self._session() as session:
            rows = list(
                session.query(PendingChatMessage)
                .filter(PendingChatMessage.session_id == session_id)
                .order_by(PendingChatMessage.id.asc())
                .limit(1)
                .all()
            )
            messages = [str(row.message) for row in rows]
            for row in rows:
                session.delete(row)
            session.commit()
            return messages

    def list_chat_messages(self, session_id: str) -> list[dict[str, object]]:
        with self._session() as session:
            rows = (
                session.query(PendingChatMessage)
                .filter(PendingChatMessage.session_id == session_id)
                .order_by(PendingChatMessage.id.asc())
                .all()
            )
            return [{"id": int(cast(int, row.id)), "message": str(row.message)} for row in rows]

    def cancel_chat_message(self, session_id: str, message_id: int) -> bool:
        with self._session() as session:
            row = session.query(PendingChatMessage).filter(
                PendingChatMessage.id == message_id,
                PendingChatMessage.session_id == session_id,
            ).one_or_none()
            if row is None:
                return False
            session.delete(row)
            session.commit()
            return True

    def _ensure_sqlite_legacy_columns(self) -> None:
        """给存量 SQLite 库补历史 ALTER 加的列。``create_all`` 不会给已存在的
        表加列——老库若缺这些列，首次读写会报 ``no such column``。"""
        engine = db.get_engine(self._db_path)
        with engine.begin() as conn:
            for table, column, decl in (
                ("users", "avatar_url", "TEXT"),
                ("users", "display_name", "TEXT"),
                ("users", "org_id", "TEXT"),
                ("user_api_keys", "plaintext", "TEXT"),
                ("user_api_keys", "managed", "BOOLEAN NOT NULL DEFAULT 0"),
                ("user_profiles", "response_effort", "INTEGER NOT NULL DEFAULT 5"),
            ):
                try:
                    conn.exec_driver_sql(f"ALTER TABLE {table} ADD COLUMN {column} {decl}")
                except Exception:  # noqa: BLE001 — duplicate column：已存在，忽略
                    pass

    # ------------------------------------------------------------------
    # Admin
    # ------------------------------------------------------------------

    def ensure_admin_from_env_or_bootstrap(
        self,
        user_id: str,
        *,
        email: str | None = None,
        platform_admin: bool | None = None,
        allow_bootstrap: bool = True,
        admin_user_ids: set[str] | None = None,
        admin_emails: set[str] | None = None,
    ) -> bool:
        configured_ids = admin_user_ids if admin_user_ids is not None else _env_set("BLADE_ADMIN_USER_IDS")
        configured_emails = (
            admin_emails if admin_emails is not None else _env_set("BLADE_ADMIN_EMAILS", lower=True)
        )
        normalized_email = (email or "").strip().lower()
        if platform_admin:
            with self._session() as s:
                self._grant_admin(s, user_id, "oauth")
                s.commit()
            return True
        if user_id in configured_ids or (normalized_email and normalized_email in configured_emails):
            with self._session() as s:
                self._grant_admin(s, user_id, "env")
                s.commit()
            return True
        if platform_admin is False:
            # BO 明说不是管理员：既不能 bootstrap，也要撤掉此前由 BO/兜底授予的
            # 权限（BO 后台降级后必须跟着掉）。env 白名单是运维显式配置，上面
            # 已经先返回，不受这里影响。
            with self._session() as s:
                row = s.get(UserAdmin, user_id)
                if row is None:
                    return False
                # 绝大多数请求都是普通用户，先读一次避免把纯判定变成写事务。
                if row.source not in ("oauth", "bootstrap"):
                    # env / manual 是运维显式动作，不由 BO 撤销。
                    return True
                s.delete(row)
                s.commit()
            return False

        if not allow_bootstrap:
            return self.is_admin(user_id)

        # 原 BEGIN IMMEDIATE 保护的是从这里开始的"判断 admin_count==0 + 写入"——
        # 单进程用 Lock 序列化；PG 下额外拿 advisory lock 防跨进程 bootstrap 竞态。
        with self._admin_bootstrap_lock:
            with self._session() as s:
                if db.is_postgresql(s):
                    s.execute(
                        sa.text("SELECT pg_advisory_xact_lock(:k)"),
                        {"k": db.PG_ADMIN_BOOTSTRAP_LOCK_KEY},
                    )
                if self._is_admin(s, user_id):
                    s.commit()
                    return True
                if self._admin_count(s) == 0:
                    self._grant_admin(s, user_id, "bootstrap")
                    s.commit()
                    return True
                s.commit()
                return False

    def is_admin(self, user_id: str) -> bool:
        with self._session() as s:
            return self._is_admin(s, user_id)

    def grant_admin(self, user_id: str, *, source: str = "manual") -> None:
        with self._session() as s:
            self._grant_admin(s, user_id, source)
            s.commit()

    def revoke_admin(self, user_id: str) -> None:
        with self._session() as s:
            if self._admin_count(s) <= 1 and self._is_admin(s, user_id):
                raise ValueError("cannot revoke the last admin")
            s.execute(sa.delete(UserAdmin).where(UserAdmin.user_id == user_id))
            s.commit()

    def list_admins(self) -> list[dict[str, str | None]]:
        with self._session() as s:
            rows = s.execute(
                sa.select(
                    UserAdmin.user_id,
                    AuthUser.username,
                    AuthUser.display_name,
                    UserAdmin.source,
                    UserAdmin.created_at,
                )
                .outerjoin(AuthUser, AuthUser.id == UserAdmin.user_id)
                .order_by(
                    UserAdmin.created_at.asc()
                )
            ).all()
        return [
            {
                "user_id": str(r[0]),
                "username": str(r[1]) if r[1] is not None else None,
                "display_name": str(r[2]) if r[2] is not None else None,
                "source": str(r[3]),
                "created_at": str(r[4]),
            }
            for r in rows
        ]

    def _grant_admin(self, s: Session, user_id: str, source: str) -> None:
        stmt = db.dialect_insert(s)(UserAdmin).values(
            user_id=user_id, source=source, created_at=datetime.now(timezone.utc).isoformat()
        )
        if source in _EXPLICIT_ADMIN_SOURCES:
            # env / manual 是运维显式动作，要能覆盖已有的 oauth / bootstrap 来源，
            # 否则 BO 把这个人降级时，连运维手动授予的权限一起删掉。
            stmt = stmt.on_conflict_do_update(index_elements=["user_id"], set_={"source": source})
        else:
            stmt = stmt.on_conflict_do_nothing(index_elements=["user_id"])
        s.execute(stmt)

    def _is_admin(self, s: Session, user_id: str) -> bool:
        return s.get(UserAdmin, user_id) is not None

    def _admin_count(self, s: Session) -> int:
        return int(s.execute(sa.select(sa.func.count()).select_from(UserAdmin)).scalar_one())

    # ------------------------------------------------------------------
    # Biz role whitelist
    # ------------------------------------------------------------------

    def get_biz_role_whitelist(self, user_id: str, solution_id: str) -> list[str] | None:
        with self._session() as s:
            rows = s.execute(
                sa.select(UserBizRoleWhitelist.biz_role_id)
                .where(
                    UserBizRoleWhitelist.user_id == user_id,
                    UserBizRoleWhitelist.solution_id == solution_id,
                )
                .order_by(UserBizRoleWhitelist.biz_role_id.asc())
            ).all()
        return None if not rows else [str(r[0]) for r in rows]

    def set_biz_role_whitelist(self, user_id: str, solution_id: str, biz_role_ids: list[str]) -> None:
        now = datetime.now(timezone.utc).isoformat()
        unique_ids = sorted({role_id.strip() for role_id in biz_role_ids if role_id.strip()})
        with self._session() as s:
            s.execute(
                sa.delete(UserBizRoleWhitelist).where(
                    UserBizRoleWhitelist.user_id == user_id,
                    UserBizRoleWhitelist.solution_id == solution_id,
                )
            )
            if unique_ids:
                s.execute(
                    sa.insert(UserBizRoleWhitelist),
                    [
                        {
                            "user_id": user_id,
                            "solution_id": solution_id,
                            "biz_role_id": role_id,
                            "created_at": now,
                        }
                        for role_id in unique_ids
                    ],
                )
            s.commit()

    # ------------------------------------------------------------------
    # Preferences / env buckets
    # ------------------------------------------------------------------

    _PROFILE_CHOICES_PREFIX = "multi:v1:"

    @classmethod
    def _decode_profile_choices(cls, value: object) -> list[str]:
        if value is None:
            return []
        raw = str(value).strip()
        if not raw:
            return []
        if not raw.startswith(cls._PROFILE_CHOICES_PREFIX):
            # Profiles saved before multi-select stored one untagged plain-text choice.
            return [raw]
        try:
            parsed = json.loads(raw.removeprefix(cls._PROFILE_CHOICES_PREFIX))
        except json.JSONDecodeError:
            return []
        if not isinstance(parsed, list):
            return []
        normalized: list[str] = []
        for item in parsed:
            if not isinstance(item, str):
                continue
            cleaned = item.strip()
            if cleaned and cleaned not in normalized:
                normalized.append(cleaned)
        return normalized

    @classmethod
    def _encode_profile_choices(cls, values: list[str]) -> str | None:
        if not values:
            return None
        payload = json.dumps(values, ensure_ascii=False, separators=(",", ":"))
        return f"{cls._PROFILE_CHOICES_PREFIX}{payload}"

    def get_user_profile(self, user_id: str) -> UserProfileRecord:
        with self._session() as s:
            row = s.execute(
                sa.select(
                    UserProfile.work_identity,
                    UserProfile.primary_goal,
                    UserProfile.coding_experience,
                    UserProfile.result_preference,
                    UserProfile.response_effort,
                    UserProfile.onboarding_handled,
                    UserProfile.updated_at,
                ).where(UserProfile.user_id == user_id)
            ).first()
            if row is None:
                return UserProfileRecord()
            return UserProfileRecord(
                work_identity=self._decode_profile_choices(row[0]),
                primary_goal=self._decode_profile_choices(row[1]),
                coding_experience=None if row[2] is None else str(row[2]),
                result_preference=None if row[3] is None else str(row[3]),
                response_effort=int(row[4]) if row[4] is not None else 5,
                onboarding_handled=bool(row[5]),
                updated_at=row[6] if isinstance(row[6], datetime) else None,
            )

    @staticmethod
    def _upsert_user_profile(
        s: Session,
        user_id: str,
        *,
        insert_values: dict[str, object],
        update_values: dict[str, object],
    ) -> None:
        dialect = s.get_bind().dialect.name
        if dialect in {"sqlite", "postgresql"}:
            stmt = db.dialect_insert(s)(UserProfile).values(
                user_id=user_id,
                **insert_values,
            )
            stmt = stmt.on_conflict_do_update(
                index_elements=["user_id"],
                set_=update_values,
            )
            s.execute(stmt)
            return
        # Dameng does not compile SQLite/PostgreSQL ON CONFLICT syntax. A
        # single MERGE statement keeps first writes atomic across server workers.
        insert_columns = {"user_id": user_id, **insert_values}
        update_sql = ", ".join(
            f"target.{field} = :update_{field}" for field in update_values
        )
        insert_names = ", ".join(insert_columns)
        insert_params = ", ".join(f":insert_{field}" for field in insert_columns)
        params = {
            **{f"update_{field}": value for field, value in update_values.items()},
            **{f"insert_{field}": value for field, value in insert_columns.items()},
            "match_user_id": user_id,
        }
        s.execute(
            sa.text(
                "MERGE INTO user_profiles target "
                "USING (SELECT :match_user_id AS user_id FROM DUAL) source "
                "ON (target.user_id = source.user_id) "
                f"WHEN MATCHED THEN UPDATE SET {update_sql} "
                f"WHEN NOT MATCHED THEN INSERT ({insert_names}) "
                f"VALUES ({insert_params})"
            ),
            params,
        )

    def save_user_profile(
        self,
        user_id: str,
        *,
        work_identity: list[str] | None = None,
        primary_goal: list[str] | None = None,
        coding_experience: str | None = None,
        result_preference: str | None = None,
        response_effort: int = 5,
    ) -> UserProfileRecord:
        values = {
            "work_identity": self._encode_profile_choices(work_identity or []),
            "primary_goal": self._encode_profile_choices(primary_goal or []),
            "coding_experience": coding_experience,
            "result_preference": result_preference,
            "response_effort": response_effort,
            "onboarding_handled": True,
            "updated_at": datetime.now(timezone.utc),
        }
        with self._session() as s:
            self._upsert_user_profile(
                s,
                user_id,
                insert_values=values,
                update_values=values,
            )
            s.commit()
        return self.get_user_profile(user_id)

    def skip_user_profile(self, user_id: str) -> UserProfileRecord:
        now = datetime.now(timezone.utc)
        values = {"onboarding_handled": True, "updated_at": now}
        with self._session() as s:
            self._upsert_user_profile(
                s,
                user_id,
                insert_values=values,
                update_values=values,
            )
            s.commit()
        return self.get_user_profile(user_id)

    def clear_user_profile(self, user_id: str) -> UserProfileRecord:
        now = datetime.now(timezone.utc)
        with self._session() as s:
            values = {
                "work_identity": None,
                "primary_goal": None,
                "coding_experience": None,
                "result_preference": None,
                "response_effort": 5,
                "updated_at": now,
            }
            self._upsert_user_profile(
                s,
                user_id,
                insert_values={"onboarding_handled": False, **values},
                # Deliberately exclude onboarding_handled: clear preserves the
                # existing state.
                update_values=values,
            )
            s.commit()
        return self.get_user_profile(user_id)

    def get_preference(self, user_id: str, key: str) -> str | None:
        with self._session() as s:
            row = s.execute(
                sa.select(UserPreference.value).where(
                    UserPreference.user_id == user_id, UserPreference.key == key
                )
            ).first()
        return None if row is None else str(row[0])

    def set_preference(self, user_id: str, key: str, value: str) -> None:
        with self._session() as s:
            stmt = db.dialect_insert(s)(UserPreference).values(
                user_id=user_id, key=key, value=value, updated_at=sa.func.now()
            )
            stmt = stmt.on_conflict_do_update(
                index_elements=["user_id", "key"],
                set_={"value": stmt.excluded.value, "updated_at": sa.func.now()},
            )
            s.execute(stmt)
            s.commit()

    def compare_and_set_preference(
        self, user_id: str, key: str, expected: str | None, value: str
    ) -> bool:
        """Atomically replace one observed value across SQLite/PG workers."""
        with self._session() as s:
            if expected is None:
                stmt = db.dialect_insert(s)(UserPreference).values(
                    user_id=user_id, key=key, value=value, updated_at=sa.func.now()
                ).on_conflict_do_nothing(index_elements=["user_id", "key"])
            else:
                stmt = sa.update(UserPreference).where(
                    UserPreference.user_id == user_id,
                    UserPreference.key == key,
                    UserPreference.value == expected,
                ).values(value=value, updated_at=sa.func.now())
            changed = db.rowcount(s.execute(stmt)) == 1
            s.commit()
            return changed

    def delete_preference(self, user_id: str, key: str) -> None:
        with self._session() as s:
            s.execute(
                sa.delete(UserPreference).where(
                    UserPreference.user_id == user_id,
                    UserPreference.key == key,
                )
            )
            s.commit()

    def get_env_bucket(self, user_id: str, bucket: str) -> dict[str, str]:
        with self._session() as s:
            row = s.execute(
                sa.select(UserEnvBucket.env_json).where(
                    UserEnvBucket.user_id == user_id, UserEnvBucket.bucket == bucket
                )
            ).first()
        if row is None:
            return {}
        try:
            parsed = json.loads(str(row[0]))
        except (ValueError, TypeError):
            return {}
        if not isinstance(parsed, dict):
            return {}
        return {str(k): str(v) for k, v in parsed.items()}

    def set_env_bucket(self, user_id: str, bucket: str, env: dict[str, str]) -> None:
        env_json = json.dumps({str(k): str(v) for k, v in env.items()}, ensure_ascii=False)
        with self._session() as s:
            stmt = db.dialect_insert(s)(UserEnvBucket).values(
                user_id=user_id, bucket=bucket, env_json=env_json, updated_at=sa.func.now()
            )
            stmt = stmt.on_conflict_do_update(
                index_elements=["user_id", "bucket"],
                set_={"env_json": stmt.excluded.env_json, "updated_at": sa.func.now()},
            )
            s.execute(stmt)
            s.commit()

    def list_env_buckets(self, user_id: str) -> dict[str, dict[str, str]]:
        with self._session() as s:
            rows = s.execute(
                sa.select(UserEnvBucket.bucket, UserEnvBucket.env_json)
                .where(UserEnvBucket.user_id == user_id)
                .order_by(UserEnvBucket.bucket.asc())
            ).all()
        result: dict[str, dict[str, str]] = {}
        for bucket, env_json in rows:
            try:
                parsed = json.loads(str(env_json))
            except (ValueError, TypeError):
                continue
            if isinstance(parsed, dict):
                result[str(bucket)] = {str(k): str(v) for k, v in parsed.items()}
        return result

    def delete_env_bucket(self, user_id: str, bucket: str) -> None:
        with self._session() as s:
            s.execute(
                sa.delete(UserEnvBucket).where(
                    UserEnvBucket.user_id == user_id, UserEnvBucket.bucket == bucket
                )
            )
            s.commit()

    # ------------------------------------------------------------------
    # Users / OAuth
    # ------------------------------------------------------------------

    def get_by_id(self, user_id: str) -> User | None:
        with self._session() as s:
            return self._get_by_id(s, user_id)

    def get_by_ids(self, user_ids: set[str] | list[str]) -> dict[str, User]:
        """Load several users with one query, keyed by their stable IDs."""
        ids = list(dict.fromkeys(user_ids))
        if not ids:
            return {}
        with self._session() as s:
            rows = s.execute(
                sa.select(
                    AuthUser.id,
                    AuthUser.username,
                    AuthUser.avatar_url,
                    AuthUser.created_at,
                    AuthUser.display_name,
                    AuthUser.org_id,
                ).where(AuthUser.id.in_(ids))
            ).all()
        return {
            str(row[0]): User(
                id=row[0],
                username=row[1],
                avatar_url=row[2],
                created_at=datetime.fromisoformat(row[3]),
                display_name=row[4],
                org_id=row[5] or "",
            )
            for row in rows
        }

    def list_user_ids(self) -> list[str]:
        with self._session() as s:
            rows = s.execute(sa.select(AuthUser.id).order_by(AuthUser.created_at.asc())).all()
        return [str(r[0]) for r in rows if r and r[0] is not None]

    def list_users(self) -> list[User]:
        with self._session() as s:
            rows = s.execute(
                sa.select(
                    AuthUser.id,
                    AuthUser.username,
                    AuthUser.avatar_url,
                    AuthUser.created_at,
                    AuthUser.display_name,
                    AuthUser.org_id,
                ).order_by(AuthUser.created_at.asc())
            ).all()
        return [
            User(
                id=r[0],
                username=r[1],
                avatar_url=r[2],
                created_at=datetime.fromisoformat(r[3]),
                display_name=r[4],
                org_id=r[5] or "",
            )
            for r in rows
        ]

    def get_by_username(self, username: str) -> User | None:
        with self._session() as s:
            row = s.execute(
                sa.select(
                    AuthUser.id,
                    AuthUser.username,
                    AuthUser.avatar_url,
                    AuthUser.created_at,
                    AuthUser.display_name,
                    AuthUser.org_id,
                ).where(AuthUser.username == username)
            ).first()
        if not row:
            return None
        return User(
            id=row[0],
            username=row[1],
            avatar_url=row[2],
            created_at=datetime.fromisoformat(row[3]),
            display_name=row[4],
            org_id=row[5] or "",
        )

    def set_display_name(self, user_id: str, display_name: str | None) -> None:
        """Store the OIDC display name (claims.name) for a user.

        Called on each authenticated request's provisioning; skips the write
        when unchanged to avoid churn.
        """
        normalized = (display_name or "").strip() or None
        with self._session() as s:
            current = s.execute(
                sa.select(AuthUser.display_name).where(AuthUser.id == user_id)
            ).first()
            if current is None or current[0] == normalized:
                return
            s.execute(
                sa.update(AuthUser)
                .where(AuthUser.id == user_id)
                .values(display_name=normalized)
            )
            s.commit()

    def _get_by_id(self, s: Session, user_id: str) -> User | None:
        row = s.execute(
            sa.select(
                AuthUser.id,
                AuthUser.username,
                AuthUser.avatar_url,
                AuthUser.created_at,
                AuthUser.display_name,
                AuthUser.org_id,
            ).where(AuthUser.id == user_id)
        ).first()
        if not row:
            return None
        return User(
            id=row[0],
            username=row[1],
            avatar_url=row[2],
            created_at=datetime.fromisoformat(row[3]),
            display_name=row[4],
            org_id=row[5] or "",
        )

    def set_org_ids(
        self, org_by_user_id: dict[str, str], *, deadline: float | None = None,
        cancelled: threading.Event | None = None,
    ) -> None:
        """Persist org_id for a batch of users (from a bo org sync).

        Only updates users that already exist locally and whose org_id changed.
        Empty string means "no organization". Missing users are skipped silently
        (they simply haven't been provisioned locally yet).
        """
        if not org_by_user_id:
            return
        normalized = {uid: (org_id or "").strip() for uid, org_id in org_by_user_id.items()}

        def changes(s: Session) -> dict[str, str]:
            existing = {
                str(row[0]): row[1] or ""
                for row in s.execute(
                    sa.select(AuthUser.id, AuthUser.org_id).where(
                        AuthUser.id.in_(list(normalized))
                    )
                ).all()
            }
            return {uid: value for uid, value in normalized.items()
                    if uid in existing and existing[uid] != value}

        def write(s: Session) -> None:
            for uid, org_id in changes(s).items():
                s.execute(sa.update(AuthUser).where(AuthUser.id == uid).values(org_id=org_id))

        self._bounded_user_transaction(
            lambda s: _UNSET if changes(s) else None, write,
            deadline=deadline, cancelled=cancelled,
        )

    def create_oauth_user(
        self,
        username: str,
        avatar_url: str | None = None,
        *,
        user_id: str | None = None,
    ) -> User:
        with self._session() as s:
            try:
                if user_id is not None and self._user_id_in_use(s, user_id):
                    raise ValueError("User ID is already in use")
                user = self._create_oauth_user(s, username, avatar_url, user_id=user_id)
                s.commit()
                return user
            except IntegrityError as exc:
                s.rollback()
                raise ValueError(f"Username '{username}' already exists") from exc

    @staticmethod
    def _user_id_in_use(s: Session, user_id: str) -> bool:
        # A dangling binding reserves its BA ID for same-ID recovery. Reusing
        # that ID for a different identity would give both users the same ACL.
        return bool(s.scalar(sa.select(sa.or_(
            sa.exists().where(AuthUser.id == user_id),
            sa.exists().where(OAuthAccount.user_id == user_id),
        ))))

    def _create_oauth_user(
        self,
        s: Session,
        username: str,
        avatar_url: str | None = None,
        *,
        user_id: str | None = None,
    ) -> User:
        resolved_user_id = user_id
        if resolved_user_id is None:
            while True:
                resolved_user_id = uuid.uuid4().hex[:12]
                if not self._user_id_in_use(s, resolved_user_id):
                    break
        now = datetime.now(timezone.utc).isoformat()
        s.execute(
            sa.insert(AuthUser).values(
                id=resolved_user_id,
                username=username,
                password_hash="",
                avatar_url=avatar_url,
                created_at=now,
            )
        )
        return User(
            id=resolved_user_id,
            username=username,
            avatar_url=avatar_url,
            created_at=datetime.fromisoformat(now),
        )

    def find_or_create_oauth_user(self, provider: str, info: OAuthUserInfo) -> User:
        return self.find_or_create_oauth_user_with_result(provider, info).user

    def find_or_create_oauth_user_with_result(
        self,
        provider: str,
        info: OAuthUserInfo,
        *,
        display_name: str | None | object = _UNSET,
        deadline: float | None = None,
        cancelled: threading.Event | None = None,
        budget_seconds: float | None = None,
    ) -> OAuthProvisionResult:
        """Resolve a stable binding; Python and Go use this same transaction protocol."""
        def read(s: Session) -> OAuthProvisionResult | object:
            binding = self._oauth_binding(s, provider, info.provider_user_id)
            user = self._get_by_id(s, binding.user_id) if binding else None
            if user and not self._provision_changes(user, binding, info, display_name):
                return OAuthProvisionResult(user, False)
            return _UNSET

        return self._bounded_user_transaction(
            read, lambda s: self._provision_transaction(s, provider, info, display_name),
            deadline=deadline, cancelled=cancelled, budget_seconds=budget_seconds,
        )

    def _bounded_user_transaction(
        self, read: Callable[[Session], Any], write: Callable[[Session], Any], *,
        deadline: float | None = None,
        cancelled: threading.Event | None = None,
        budget_seconds: float | None = None,
    ) -> Any:
        """No-change reads and bounded writes share one user-domain protocol.

        read returns _UNSET when a write is necessary. write must recheck in
        its new transaction and must not commit independently.
        """
        budget = getattr(self, "_provision_budget_seconds", 0.5) if budget_seconds is None else budget_seconds
        if budget <= 0:
            raise ValueError("user transaction budget must be positive")
        until = deadline if deadline is not None else float("inf")
        until = min(until, time.monotonic() + budget)
        for attempt in range(8):
            if time.monotonic() >= until or (
                cancelled is not None and cancelled.is_set()
            ):
                raise UserProvisionBusy("user database is busy")
            try:
                return self._user_transaction_attempt(read, write, until, cancelled)
            except PoolTimeout as exc:
                raise UserProvisionBusy("user database connection pool is busy") from exc
            except (DBAPIError, _OAuthBindingRace) as exc:
                if getattr(getattr(exc, "orig", None), "sqlstate", None) == "57014":
                    raise UserProvisionBusy("user database budget exhausted") from exc
                if not self._provision_retryable(exc):
                    raise
                if attempt == 7 or time.monotonic() >= until:
                    raise UserProvisionBusy("user database is busy") from exc
                delay = min(0.005 * (2**attempt), 0.064, max(0, until - time.monotonic()))
                if cancelled is not None:
                    cancelled.wait(delay)
                else:
                    time.sleep(delay)
        raise UserProvisionBusy("user database is busy")

    def _user_transaction_attempt(
        self,
        read: Callable[[Session], Any],
        write: Callable[[Session], Any],
        until: float,
        cancelled: threading.Event | None,
    ) -> Any:
        # Pin one physical connection until connection-local settings are restored.
        engine = self._sessionmaker.kw["bind"]

        def check_budget() -> None:
            if time.monotonic() >= until or (
                cancelled is not None and cancelled.is_set()
            ):
                raise UserProvisionBusy("user database budget exhausted")

        with engine.connect() as connection:
            # A synchronous pool checkout cannot be interrupted. Never allow a
            # cancelled/expired checkout to perform late provisioning writes.
            check_budget()
            sqlite = connection.dialect.name == "sqlite"
            old_timeout = None
            if sqlite:
                old_timeout = connection.exec_driver_sql(
                    "PRAGMA busy_timeout"
                ).scalar_one()
                connection.exec_driver_sql("PRAGMA busy_timeout=0")
                connection.commit()

            def before_execute(
                conn: Any,
                cursor: Any,
                statement: str,
                parameters: Any,
                context: Any,
                many: bool,
            ) -> None:
                check_budget()
                if not sqlite:
                    ms = max(1, int((until - time.monotonic()) * 1000))
                    cursor.execute(f"SET LOCAL statement_timeout = {ms}")

            event.listen(connection, "before_cursor_execute", before_execute)
            try:
                with Session(
                    bind=connection, autoflush=False, expire_on_commit=False
                ) as s:
                    if not sqlite:
                        ms = max(1, int((until - time.monotonic()) * 1000))
                        s.execute(sa.text(f"SET LOCAL statement_timeout = {ms}"))
                    result = read(s)
                    if result is not _UNSET:
                        check_budget()
                        return result
                    s.rollback()
                    if sqlite:
                        s.execute(sa.text("BEGIN IMMEDIATE"))
                    else:
                        s.execute(
                            sa.text("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
                        )
                        ms = max(1, int((until - time.monotonic()) * 1000))
                        s.execute(sa.text(f"SET LOCAL statement_timeout = {ms}"))
                    result = write(s)
                    check_budget()
                    s.commit()
                    return result
            finally:
                event.remove(connection, "before_cursor_execute", before_execute)
                connection.rollback()
                if old_timeout is not None:
                    connection.exec_driver_sql(
                        f"PRAGMA busy_timeout={int(old_timeout)}"
                    )
                    connection.commit()

    @staticmethod
    def _provision_retryable(exc: DBAPIError | _OAuthBindingRace) -> bool:
        if isinstance(exc, _OAuthBindingRace):
            return True
        original = exc.orig
        code = getattr(original, "sqlstate", None)
        if code in {"40001", "40P01"}:
            return True
        if code == "23505":
            return getattr(
                getattr(original, "diag", None), "constraint_name", None
            ) in {
                "users_pkey",
                "users_username_key",
                "uq_oauth_provider_sub",
            }
        code = getattr(original, "sqlite_errorcode", None)
        return code in {
            sqlite3.SQLITE_CONSTRAINT_UNIQUE,
            sqlite3.SQLITE_CONSTRAINT_PRIMARYKEY,
        } or (isinstance(code, int) and code & 255 == sqlite3.SQLITE_BUSY)

    @staticmethod
    def _oauth_binding(s: Session, provider: str, subject: str) -> Any:
        return s.execute(
            sa.select(OAuthAccount).where(
                OAuthAccount.provider == provider,
                OAuthAccount.provider_user_id == subject,
            )
        ).scalar_one_or_none()

    @staticmethod
    def _provision_changes(
        user: User, binding: Any, info: OAuthUserInfo, display_name: Any
    ) -> bool:
        desired = info.username.strip()
        return bool(
            (
                desired
                and user.username != desired
                and not user.username.startswith(f"{desired}_")
            )
            or (info.avatar_url is not None and user.avatar_url != info.avatar_url)
            or binding.provider_username != info.username
            or binding.avatar_url != info.avatar_url
            or binding.union_id != info.union_id
            or (
                display_name is not _UNSET
                and user.display_name != ((display_name or "").strip() or None)
            )
        )

    def _provision_transaction(
        self, s: Session, provider: str, info: OAuthUserInfo, display_name: Any
    ) -> OAuthProvisionResult:
        binding = self._oauth_binding(s, provider, info.provider_user_id)
        user = self._get_by_id(s, binding.user_id) if binding else None
        was_created = binding is None
        if user is None:
            preferred = binding.user_id if binding else None
            if (
                not binding
                and provider == "casdoor"
                and not self._user_id_in_use(s, info.provider_user_id)
            ):
                preferred = info.provider_user_id
            user = self._create_oauth_user(
                s,
                self._ensure_unique_username(s, info.username),
                info.avatar_url,
                user_id=preferred,
            )
        self._link_oauth(s, user.id, provider, info)
        self._sync_user_profile(
            s, user.id, username=info.username, avatar_url=info.avatar_url
        )
        if display_name is not _UNSET:
            normalized = (display_name or "").strip() or None
            if user.display_name != normalized:
                s.execute(
                    sa.update(AuthUser)
                    .where(AuthUser.id == user.id)
                    .values(display_name=normalized)
                )
        result = self._get_by_id(s, user.id)
        assert result is not None  # This transaction has just created or updated it.
        return OAuthProvisionResult(result, was_created)

    def ensure_casdoor_user(
        self, casdoor_sub: str, username: str, avatar_url: str | None = None, *,
        deadline: float | None = None,
        cancelled: threading.Event | None = None,
        budget_seconds: float | None = None,
    ) -> User:
        return self.ensure_casdoor_user_with_result(
            casdoor_sub,
            username,
            avatar_url,
            deadline=deadline,
            cancelled=cancelled,
            budget_seconds=budget_seconds,
        ).user

    def ensure_casdoor_user_with_result(
        self,
        casdoor_sub: str,
        username: str,
        avatar_url: str | None = None,
        *,
        display_name: str | None | object = _UNSET,
        deadline: float | None = None,
        cancelled: threading.Event | None = None,
        budget_seconds: float | None = None,
    ) -> OAuthProvisionResult:
        return self.find_or_create_oauth_user_with_result(
            "casdoor",
            OAuthUserInfo(
                provider_user_id=casdoor_sub, username=username, avatar_url=avatar_url
            ),
            display_name=display_name,
            deadline=deadline,
            cancelled=cancelled,
            budget_seconds=budget_seconds,
        )

    def get_casdoor_subject_for_user(self, user_id: str) -> str | None:
        """Return the Casdoor subject currently bound to a local user."""
        with self._session() as s:
            row = s.execute(
                sa.select(OAuthAccount.provider_user_id)
                .where(
                    OAuthAccount.provider == "casdoor", OAuthAccount.user_id == user_id
                )
                .order_by(OAuthAccount.id.asc())
                .limit(1)
            ).first()
        if row is None or row[0] is None:
            return None
        return str(row[0])

    def update_avatar(self, user_id: str, avatar_url: str | None) -> None:
        with self._session() as s:
            s.execute(
                sa.update(AuthUser)
                .where(AuthUser.id == user_id)
                .values(avatar_url=avatar_url)
            )
            s.commit()

    def ensure_unique_username(
        self, base_name: str, *, exclude_user_id: str | None = None
    ) -> str:
        with self._session() as s:
            return self._ensure_unique_username(
                s, base_name, exclude_user_id=exclude_user_id
            )

    def _ensure_unique_username(
        self, s: Session, base_name: str, *, exclude_user_id: str | None = None
    ) -> str:
        base = base_name.strip() or "user"
        candidate = base
        if not self._username_exists(s, candidate, exclude_user_id=exclude_user_id):
            return candidate
        while True:
            candidate = f"{base}_{secrets.token_hex(2)}"
            if not self._username_exists(s, candidate, exclude_user_id=exclude_user_id):
                return candidate

    def _link_oauth(
        self, s: Session, user_id: str, provider: str, info: OAuthUserInfo
    ) -> None:
        existing = self._oauth_binding(s, provider, info.provider_user_id)
        if existing:
            if existing.user_id != user_id:
                raise _OAuthBindingRace("OAuth identity is already bound to a different user")
            changes = {
                key: value
                for key, value in {
                    "union_id": info.union_id,
                    "provider_username": info.username,
                    "avatar_url": info.avatar_url,
                }.items()
                if getattr(existing, key) != value
            }
            if changes:
                s.execute(
                    sa.update(OAuthAccount)
                    .where(OAuthAccount.id == existing.id)
                    .values(**changes)
                )
            return

        now = datetime.now(timezone.utc).isoformat()
        s.execute(
            sa.insert(OAuthAccount).values(
                user_id=user_id,
                provider=provider,
                provider_user_id=info.provider_user_id,
                union_id=info.union_id,
                provider_username=info.username,
                avatar_url=info.avatar_url,
                created_at=now,
            )
        )

    def sync_user_profile(
        self,
        user_id: str,
        *,
        username: str | None = None,
        avatar_url: str | None = None,
    ) -> User | None:
        with self._session() as s:
            user = self._sync_user_profile(
                s, user_id, username=username, avatar_url=avatar_url
            )
            s.commit()
            return user

    def _sync_user_profile(
        self,
        s: Session,
        user_id: str,
        *,
        username: str | None = None,
        avatar_url: str | None = None,
    ) -> User | None:
        current = self._get_by_id(s, user_id)
        if current is None:
            return None

        next_username = current.username
        if username is not None and username.strip():
            desired = username.strip()
            already_using_desired_base = (
                current.username == desired
                or current.username.startswith(f"{desired}_")
            )
            if not already_using_desired_base:
                next_username = self._ensure_unique_username(
                    s, desired, exclude_user_id=user_id
                )

        next_avatar = avatar_url if avatar_url is not None else current.avatar_url
        if next_username == current.username and next_avatar == current.avatar_url:
            return current

        s.execute(
            sa.update(AuthUser)
            .where(AuthUser.id == user_id)
            .values(
                **{
                    key: value
                    for key, value in {
                        "username": next_username,
                        "avatar_url": next_avatar,
                    }.items()
                    if getattr(current, key) != value
                }
            )
        )
        return self._get_by_id(s, user_id)

    def _username_exists(
        self, s: Session, username: str, *, exclude_user_id: str | None = None
    ) -> bool:
        stmt = sa.select(sa.literal(1)).where(AuthUser.username == username)
        if exclude_user_id is not None:
            stmt = stmt.where(AuthUser.id != exclude_user_id)
        return s.execute(stmt.limit(1)).first() is not None


def _env_set(name: str, *, lower: bool = False) -> set[str]:
    import os

    values = set()
    for raw in os.environ.get(name, "").split(","):
        value = raw.strip()
        if value:
            values.add(value.lower() if lower else value)
    return values
