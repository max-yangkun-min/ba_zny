"""Personal API key store — SQLAlchemy ORM 版，共用 :class:`UserDB` 的
``user_api_keys`` 表。该模块只关心 CRUD 与 hash 校验，不建表(schema 唯一来源是
``db_models.UserApiKey``，UserDB 构造时已确保存在)；middleware 与 REST 路由
分别在 :mod:`api_key_middleware` 与 :mod:`routes.api_keys` 中调用本模块。
"""

from __future__ import annotations

from blade_agent.host.runner_reads import runner_read

import hashlib
import threading
import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import cast

import sqlalchemy as sa
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from . import db
from .db_models import UserApiKey

KEY_PREFIX = "sk-blade-"
"""所有合法 key 的固定前缀。Bearer 不以此前缀开头时 middleware 应当放行给 cookie 鉴权。"""

KEY_V3_PREFIX = "sk-blade-v3-"
"""当前唯一的 PAT 前缀。blade-oauth 中心化校验。

两类 v3 令牌共用此前缀、共用验证路径，靠「是否在本地表」区分：
- blade-oauth 签发的身份 PAT：不在本地 ``user_api_keys`` 表 → 纯无状态、不可本地吊销；
- 用户经 ``/api/user/api-keys`` 自助创建的 key：落本地表 → 可吊销（验签后再查吊销表）。"""

MASK_PREFIX_LEN = 12
"""列表展示时保留的前缀字符数；包含 ``sk-blade-`` 共 12 字符。"""

MASK_SUFFIX_LEN = 4
"""列表展示时保留的尾部字符数。"""

MAX_KEYS_PER_USER = 20
"""单用户活跃 key 上限。超出后 ``create_with_plaintext`` 抛 :class:`ApiKeyQuotaExceeded`。"""


class ApiKeyError(Exception):
    """所有本模块异常的基类。"""


class ApiKeyNotFound(ApiKeyError):
    """key 不存在、不属于当前用户、或已被撤销。"""


class ApiKeyQuotaExceeded(ApiKeyError):
    """单用户活跃 key 数已达 :data:`MAX_KEYS_PER_USER`。"""


class ApiKeyAlreadyExists(ApiKeyError):
    """同一明文 key 已有活跃记录。"""


class ApiKeyReadOnly(ApiKeyError):
    """服务端托管的 key 不能由用户重命名或吊销。"""


@dataclass(frozen=True)
class ApiKeyRecord:
    """对外暴露的 API key 元数据；不含 hash。"""

    id: str
    user_id: str
    name: str
    key_prefix: str
    key_suffix: str
    created_at: datetime
    last_used_at: datetime | None
    revoked_at: datetime | None
    plaintext: str | None = None
    managed: bool = False

    @property
    def masked(self) -> str:
        """``sk-blade-abc12345...wXyZ`` 形式，供前端列表展示。"""
        return f"{self.key_prefix}...{self.key_suffix}"

    @property
    def is_active(self) -> bool:
        return self.revoked_at is None


def _hash_key(plaintext: str) -> str:
    return hashlib.sha256(plaintext.encode("utf-8")).hexdigest()


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime | None) -> str | None:
    return None if dt is None else dt.isoformat()


def _parse_dt(raw: str | None) -> datetime | None:
    return None if raw is None else datetime.fromisoformat(raw)


# 与 _row_to_record 的位置一一对应，select 时必须按此顺序取列。
_RECORD_COLUMNS = (
    UserApiKey.id,
    UserApiKey.user_id,
    UserApiKey.name,
    UserApiKey.key_prefix,
    UserApiKey.key_suffix,
    UserApiKey.created_at,
    UserApiKey.last_used_at,
    UserApiKey.revoked_at,
    UserApiKey.plaintext,
    UserApiKey.managed,
)


def _row_to_record(row) -> ApiKeyRecord:  # noqa: ANN001
    return ApiKeyRecord(
        id=str(row[0]),
        user_id=str(row[1]),
        name=str(row[2]),
        key_prefix=str(row[3]),
        key_suffix=str(row[4]),
        created_at=datetime.fromisoformat(str(row[5])),
        last_used_at=_parse_dt(row[6]),
        revoked_at=_parse_dt(row[7]),
        plaintext=None if len(row) < 9 or row[8] is None else str(row[8]),
        managed=False if len(row) < 10 else bool(row[9]),
    )


AUTO_CREATED_KEY_NAME = "系统自动创建"


class ApiKeyStore:
    """``user_api_keys`` 表的应用层封装。线程安全（实例级 lock）。"""

    def __init__(self, db_path: Path) -> None:
        self._db_path = db_path
        self._sessionmaker = db.get_sessionmaker(db_path)
        self._lock = threading.Lock()

    def _session(self) -> Session:
        return self._sessionmaker()

    # ---------- mutating ----------

    def create_with_plaintext(
        self,
        user_id: str,
        name: str,
        plaintext: str,
        *,
        revoke_legacy: bool = False,
        restore_revoked: bool = False,
        restore_revoked_by_user: bool = False,
    ) -> tuple[ApiKeyRecord, str]:
        """保存已由统一身份层签发的 key，并返回 (record, plaintext)。"""
        cleaned = name.strip()
        if not cleaned:
            raise ValueError("name must not be empty")
        if len(cleaned) > 50:
            raise ValueError("name must not exceed 50 chars")
        if not plaintext.startswith(KEY_PREFIX):
            raise ValueError("plaintext key must start with sk-blade-")

        key_hash = _hash_key(plaintext)
        key_prefix = plaintext[:MASK_PREFIX_LEN]
        key_suffix = plaintext[-MASK_SUFFIX_LEN:]
        record_id = uuid.uuid4().hex
        created_at = _now()

        with self._lock, self._session() as s:
            existing = s.execute(
                sa.select(*_RECORD_COLUMNS).where(UserApiKey.key_hash == key_hash)
            ).first()
            if existing is not None:
                record = _row_to_record(existing)
                if record.revoked_at is None:
                    raise ApiKeyAlreadyExists(
                        "Mock User 模式下每个用户只有一个固定 API Key，请使用列表中的已有 Key"
                    )
                if not restore_revoked or record.user_id != user_id:
                    raise ApiKeyAlreadyExists("api key already exists")
                s.execute(
                    sa.update(UserApiKey)
                    .where(UserApiKey.id == record.id, UserApiKey.user_id == user_id)
                    .values(
                        name=cleaned,
                        key_prefix=key_prefix,
                        key_suffix=key_suffix,
                        created_at=created_at.isoformat(),
                        last_used_at=None,
                        revoked_at=None,
                        plaintext=plaintext,
                    )
                )
                s.commit()
                restored = ApiKeyRecord(
                    id=record.id,
                    user_id=user_id,
                    name=cleaned,
                    key_prefix=key_prefix,
                    key_suffix=key_suffix,
                    created_at=created_at,
                    last_used_at=None,
                    revoked_at=None,
                    plaintext=plaintext,
                )
                return restored, plaintext

            if restore_revoked_by_user:
                reusable = s.execute(
                    sa.select(*_RECORD_COLUMNS)
                    .where(
                        UserApiKey.user_id == user_id,
                        UserApiKey.revoked_at.is_not(None),
                        UserApiKey.plaintext.is_not(None),
                    )
                    .order_by(UserApiKey.created_at.desc())
                    .limit(1)
                ).first()
                if reusable is not None:
                    record = _row_to_record(reusable)
                    restored_plaintext = record.plaintext
                    if restored_plaintext:
                        restored_prefix = restored_plaintext[:MASK_PREFIX_LEN]
                        restored_suffix = restored_plaintext[-MASK_SUFFIX_LEN:]
                        s.execute(
                            sa.update(UserApiKey)
                            .where(UserApiKey.id == record.id, UserApiKey.user_id == user_id)
                            .values(
                                name=cleaned,
                                key_prefix=restored_prefix,
                                key_suffix=restored_suffix,
                                created_at=created_at.isoformat(),
                                last_used_at=None,
                                revoked_at=None,
                            )
                        )
                        s.commit()
                        restored = ApiKeyRecord(
                            id=record.id,
                            user_id=user_id,
                            name=cleaned,
                            key_prefix=restored_prefix,
                            key_suffix=restored_suffix,
                            created_at=created_at,
                            last_used_at=None,
                            revoked_at=None,
                            plaintext=restored_plaintext,
                        )
                        return restored, restored_plaintext

            if revoke_legacy:
                s.execute(
                    sa.update(UserApiKey)
                    .where(
                        UserApiKey.user_id == user_id,
                        UserApiKey.revoked_at.is_(None),
                        UserApiKey.key_prefix != KEY_V3_PREFIX,
                    )
                    .values(revoked_at=created_at.isoformat())
                )
            active = s.execute(
                sa.select(sa.func.count())
                .select_from(UserApiKey)
                .where(UserApiKey.user_id == user_id, UserApiKey.revoked_at.is_(None))
            ).scalar_one()
            if int(active) >= MAX_KEYS_PER_USER:
                raise ApiKeyQuotaExceeded(
                    f"已达上限 {MAX_KEYS_PER_USER} 个，请删除不再使用的 key 后重试"
                )
            try:
                s.execute(
                    sa.insert(UserApiKey).values(
                        id=record_id,
                        user_id=user_id,
                        name=cleaned,
                        key_hash=key_hash,
                        key_prefix=key_prefix,
                        key_suffix=key_suffix,
                        created_at=created_at.isoformat(),
                        last_used_at=None,
                        revoked_at=None,
                        plaintext=plaintext,
                    )
                )
            except IntegrityError as exc:
                s.rollback()
                raise ApiKeyAlreadyExists("api key already exists") from exc
            s.commit()

        record = ApiKeyRecord(
            id=record_id,
            user_id=user_id,
            name=cleaned,
            key_prefix=key_prefix,
            key_suffix=key_suffix,
            created_at=created_at,
            last_used_at=None,
            revoked_at=None,
            plaintext=plaintext,
        )
        return record, plaintext

    def revoke_legacy_active_keys(self, user_id: str) -> int:
        """Revoke active legacy v1 keys for a user.

        v2 PAT records always have ``key_prefix == KEY_V3_PREFIX`` because the
        prefix length is exactly 12. Legacy ``sk-blade-*`` records and old
        hash-only records use a different prefix, so this catches both.
        """
        now = _now().isoformat()
        with self._lock, self._session() as s:
            result = s.execute(
                sa.update(UserApiKey)
                .where(
                    UserApiKey.user_id == user_id,
                    UserApiKey.revoked_at.is_(None),
                    UserApiKey.key_prefix != KEY_V3_PREFIX,
                )
                .values(revoked_at=now)
            )
            s.commit()
            return db.rowcount(result)

    def rename(self, user_id: str, key_id: str, new_name: str) -> ApiKeyRecord:
        cleaned = new_name.strip()
        if not cleaned:
            raise ValueError("name must not be empty")
        if len(cleaned) > 50:
            raise ValueError("name must not exceed 50 chars")

        with self._lock, self._session() as s:
            managed = s.execute(
                sa.select(UserApiKey.managed).where(
                    UserApiKey.id == key_id,
                    UserApiKey.user_id == user_id,
                    UserApiKey.revoked_at.is_(None),
                )
            ).first()
            if managed is None:
                raise ApiKeyNotFound(key_id)
            if bool(managed[0]):
                raise ApiKeyReadOnly(key_id)
            result = s.execute(
                sa.update(UserApiKey)
                .where(
                    UserApiKey.id == key_id,
                    UserApiKey.user_id == user_id,
                    UserApiKey.revoked_at.is_(None),
                )
                .values(name=cleaned)
            )
            s.commit()
            if db.rowcount(result) == 0:
                raise ApiKeyNotFound(key_id)
            row = s.execute(sa.select(*_RECORD_COLUMNS).where(UserApiKey.id == key_id)).first()
        assert row is not None  # 刚 update 成功
        return _row_to_record(row)

    def revoke(self, user_id: str, key_id: str) -> None:
        # 新模型下用户可合法地 0 个 key（身份令牌由 blade-oauth v3 PAT 提供），
        # 故允许吊销最后一个本地 key——否则泄露的唯一 key 无法吊销。
        now = _now().isoformat()
        with self._lock, self._session() as s:
            managed = s.execute(
                sa.select(UserApiKey.managed).where(
                    UserApiKey.id == key_id,
                    UserApiKey.user_id == user_id,
                    UserApiKey.revoked_at.is_(None),
                )
            ).first()
            if managed is None:
                raise ApiKeyNotFound(key_id)
            if bool(managed[0]):
                raise ApiKeyReadOnly(key_id)
            result = s.execute(
                sa.update(UserApiKey)
                .where(
                    UserApiKey.id == key_id,
                    UserApiKey.user_id == user_id,
                    UserApiKey.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )
            s.commit()
            if db.rowcount(result) == 0:
                raise ApiKeyNotFound(key_id)

    def revoke_active_v2_keys(self) -> int:
        """启动迁移：吊销所有残留的活跃 ``sk-blade-v2-`` key 行。

        v2 已不再签发；遗留行若仍活跃，会被 middleware/socket 的 legacy 分支按 hash
        放行（绕过验签与过期校验）。启动时一次性吊销，杜绝该旁路。
        """
        now = _now().isoformat()
        with self._lock, self._session() as s:
            result = s.execute(
                sa.update(UserApiKey)
                .where(UserApiKey.revoked_at.is_(None), UserApiKey.key_prefix == "sk-blade-v2-")
                .values(revoked_at=now)
            )
            s.commit()
            return db.rowcount(result)

    def active_v3_records(self) -> list[ApiKeyRecord]:
        """列出所有活跃 v3 key（含 plaintext）。仅供启动清理判定用。"""
        with self._lock, self._session() as s:
            rows = s.execute(
                sa.select(*_RECORD_COLUMNS).where(
                    UserApiKey.revoked_at.is_(None),
                    UserApiKey.key_prefix == KEY_V3_PREFIX,
                )
            ).all()
        return [_row_to_record(row) for row in rows]

    def revoke_by_ids(self, key_ids: Sequence[str]) -> int:
        """按主键吊销。仅供 revoke_stale_mock_keys 调用，详见其 docstring。"""
        ids = list(key_ids)
        if not ids:
            return 0
        now = _now().isoformat()
        with self._lock, self._session() as s:
            result = s.execute(
                sa.update(UserApiKey)
                .where(UserApiKey.id.in_(ids), UserApiKey.revoked_at.is_(None))
                .values(revoked_at=now)
            )
            s.commit()
            return db.rowcount(result)

    def sync_runtime_pat(
        self,
        user_id: str,
        plaintext: str,
    ) -> bool:
        """Insert or replace the single managed PAT cache row for ``user_id``.

        Replacing the row deliberately does not revoke the old plaintext. Long-lived
        SDK and extension clients may still hold it, and blade-oauth remains the
        authority for whether that credential is valid.
        """
        if not plaintext.startswith(KEY_V3_PREFIX):
            raise ValueError("runtime PAT must start with sk-blade-v3-")
        created_at = _now()
        key_hash = _hash_key(plaintext)
        key_prefix = plaintext[:MASK_PREFIX_LEN]
        key_suffix = plaintext[-MASK_SUFFIX_LEN:]
        values = {
            "name": AUTO_CREATED_KEY_NAME,
            "key_hash": key_hash,
            "key_prefix": key_prefix,
            "key_suffix": key_suffix,
            "created_at": created_at.isoformat(),
            "last_used_at": None,
            "plaintext": plaintext,
            "managed": True,
        }
        with self._lock, self._session() as s:
            existing = s.execute(
                sa.select(*_RECORD_COLUMNS).where(UserApiKey.key_hash == key_hash)
            ).first()
            if existing is not None:
                record = _row_to_record(existing)
                if record.user_id != user_id:
                    raise ApiKeyAlreadyExists("api key already exists")
                if record.revoked_at is None:
                    return False

            managed = s.execute(
                sa.select(UserApiKey.id)
                .where(
                    UserApiKey.user_id == user_id,
                    UserApiKey.revoked_at.is_(None),
                    UserApiKey.managed.is_(True),
                    UserApiKey.key_prefix == KEY_V3_PREFIX,
                )
                .order_by(UserApiKey.created_at.desc())
                .limit(1)
            ).first()
            if managed is not None:
                if existing is not None:
                    record = _row_to_record(existing)
                    s.execute(sa.delete(UserApiKey).where(UserApiKey.id == record.id))
                s.execute(
                    sa.update(UserApiKey)
                    .where(UserApiKey.id == managed[0])
                    .values(**values)
                )
                s.commit()
                return False

            active = s.execute(
                sa.select(sa.func.count())
                .select_from(UserApiKey)
                .where(UserApiKey.user_id == user_id, UserApiKey.revoked_at.is_(None))
            ).scalar_one()
            if int(active) >= MAX_KEYS_PER_USER:
                raise ApiKeyQuotaExceeded(
                    f"已达上限 {MAX_KEYS_PER_USER} 个，请删除不再使用的 key 后重试"
                )
            if existing is not None:
                record = _row_to_record(existing)
                # 恢复这行，但不改它的归属：用户手动建、又自己在界面上吊销掉的 key
                # 一旦被标成 managed 就受 ApiKeyReadOnly 保护，他此后再也删不掉。
                # 保持原样既解开了死锁，也不夺走他对自己那把钥匙的控制权。
                s.execute(
                    sa.update(UserApiKey)
                    .where(UserApiKey.id == record.id, UserApiKey.user_id == user_id)
                    .values(revoked_at=None, **{**values, "managed": record.managed})
                )
                s.commit()
                return True
            s.execute(
                sa.insert(UserApiKey).values(
                    id=uuid.uuid4().hex,
                    user_id=user_id,
                    revoked_at=None,
                    **values,
                )
            )
            s.commit()
            return True

    def touch_last_used(self, updates: dict[str, datetime]) -> None:
        """批量更新 ``last_used_at``。由 middleware 的 flush 协程调用。

        ``updates`` 是 ``{key_id: latest_ts}``；调用方(``flush_buffer_once``)负责
        swallow 失败，因为它只更新统计字段，丢失个别样本不影响业务。
        """
        if not updates:
            return
        # 批量(executemany 风格)传参在 ORM 映射类上会触发 SQLAlchemy 2.0 的
        # "ORM Bulk UPDATE by Primary Key" 策略，要求每条参数都带完整主键、且
        # 不接受 bindparam 形式的 WHERE——用底层 Table 对象绕开 ORM DML 解释，
        # 退化成普通 Core UPDATE(executemany)，语义等价原 sqlite3.executemany。
        # __table__ 的静态声明类型是宽泛的 FromClause;运行时实际是 Table,
        # cast 一下让 sa.update() 的类型检查通过。
        table = cast(sa.Table, UserApiKey.__table__)
        stmt = (
            sa.update(table)
            .where(table.c.id == sa.bindparam("kid"))
            .where(sa.or_(table.c.last_used_at.is_(None), table.c.last_used_at < sa.bindparam("lu")))
            .values(last_used_at=sa.bindparam("lu"))
        )
        with self._lock, self._session() as s:
            s.execute(stmt, [
                {"kid": key_id, "lu": when.astimezone(timezone.utc).isoformat(timespec="microseconds")}
                for key_id, when in updates.items()
            ])
            s.commit()

    # ---------- reading ----------

    def list_active(self, user_id: str) -> list[ApiKeyRecord]:
        with self._session() as s:
            rows = s.execute(
                sa.select(*_RECORD_COLUMNS)
                .where(UserApiKey.user_id == user_id, UserApiKey.revoked_at.is_(None))
                .order_by(UserApiKey.created_at.desc())
            ).all()
        return [_row_to_record(row) for row in rows]

    def active_count(self, user_id: str) -> int:
        with self._session() as s:
            row = s.execute(
                sa.select(sa.func.count())
                .select_from(UserApiKey)
                .where(UserApiKey.user_id == user_id, UserApiKey.revoked_at.is_(None))
            ).first()
        return 0 if row is None else int(row[0])

    def get_active(self, user_id: str, key_id: str) -> ApiKeyRecord:
        with self._session() as s:
            row = s.execute(
                sa.select(*_RECORD_COLUMNS).where(
                    UserApiKey.id == key_id,
                    UserApiKey.user_id == user_id,
                    UserApiKey.revoked_at.is_(None),
                )
            ).first()
        if row is None:
            raise ApiKeyNotFound(key_id)
        return _row_to_record(row)

    def first_active_plaintext(self, user_id: str) -> str | None:
        with self._session() as s:
            row = s.execute(
                sa.select(UserApiKey.plaintext)
                .where(
                    UserApiKey.user_id == user_id,
                    UserApiKey.revoked_at.is_(None),
                    UserApiKey.plaintext.is_not(None),
                )
                .order_by(UserApiKey.created_at.asc())
                .limit(1)
            ).first()
        if row is None or row[0] is None:
            return None
        return str(row[0])

    def is_revoked_plaintext(self, plaintext: str) -> bool:
        """该 plaintext 是否对应一条**已吊销**的本地 key。

        用于 v3 鉴权路径：验签通过后，若 token 是本地自助 key 且已吊销则拒；
        blade-oauth 身份 PAT 从不入本地表，这里恒为 False（纯无状态、不可本地吊销）。
        """
        key_hash = _hash_key(plaintext)
        with self._session() as s:
            row = s.execute(
                sa.select(sa.literal(1))
                .where(UserApiKey.key_hash == key_hash, UserApiKey.revoked_at.is_not(None))
                .limit(1)
            ).first()
        return row is not None

    @runner_read
    def first_active_v3_plaintext(self, user_id: str) -> str | None:
        """Return the preferred active v3 PAT plaintext for a user.

        Managed runtime PATs take precedence over keys the user created manually.
        The immutable ``managed`` flag avoids treating an editable display name as
        an ownership marker.
        """
        with self._session() as s:
            row = s.execute(
                sa.select(UserApiKey.plaintext)
                .where(
                    UserApiKey.user_id == user_id,
                    UserApiKey.revoked_at.is_(None),
                    UserApiKey.plaintext.is_not(None),
                    UserApiKey.key_prefix == KEY_V3_PREFIX,
                )
                .order_by(
                    sa.case(
                        (UserApiKey.managed.is_(True), 0),
                        else_=1,
                    ),
                    UserApiKey.created_at.desc(),
                )
                .limit(1)
            ).first()
        if row is None or row[0] is None:
            return None
        token = str(row[0])
        return token if token.startswith(KEY_V3_PREFIX) else None

    def lookup_by_plaintext(self, plaintext_key: str) -> ApiKeyRecord | None:
        """sha256 查表；未命中、不是本系统 key 或已撤销返回 None。"""
        if not plaintext_key or not plaintext_key.startswith(KEY_PREFIX):
            return None
        key_hash = _hash_key(plaintext_key)
        with self._session() as s:
            row = s.execute(
                sa.select(*_RECORD_COLUMNS).where(
                    UserApiKey.key_hash == key_hash, UserApiKey.revoked_at.is_(None)
                )
            ).first()
        return None if row is None else _row_to_record(row)

    def get_by_id(self, key_id: str) -> ApiKeyRecord | None:
        """无 user_id 校验地按 id 查询；仅用于测试断言或 admin 工具。"""
        with self._session() as s:
            row = s.execute(sa.select(*_RECORD_COLUMNS).where(UserApiKey.id == key_id)).first()
        return None if row is None else _row_to_record(row)
