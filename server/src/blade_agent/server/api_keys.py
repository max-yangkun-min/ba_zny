"""Personal API key store backed by the same SQLite database as :class:`UserDB`.

每个 ``ApiKeyStore`` 实例打开自己的连接（``check_same_thread=False`` + WAL），
与 :mod:`auth` 中 ``UserDB`` 的连接管理风格一致。该模块只关心 ``user_api_keys``
表的 CRUD 与 hash 校验，不直接处理 HTTP；middleware 与 REST 路由分别在
:mod:`api_key_middleware` 与 :mod:`routes.api_keys` 中调用本模块。
"""

from __future__ import annotations

import hashlib
import sqlite3
import threading
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

from blade_agent.host.sqlite_utils import connect_sqlite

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


def _row_to_record(row: tuple) -> ApiKeyRecord:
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
    )


_RECORD_COLS = (
    "id, user_id, name, key_prefix, key_suffix, created_at, "
    "last_used_at, revoked_at, plaintext"
)
AUTO_CREATED_KEY_NAME = "系统自动创建"


class ApiKeyStore:
    """``user_api_keys`` 表的应用层封装。线程安全（连接级 lock + WAL）。"""

    def __init__(self, db_path: Path) -> None:
        self._db_path = db_path
        self._lock = threading.Lock()

    @contextmanager
    def _connection(self):
        conn = connect_sqlite(
            self._db_path,
            pragmas=("PRAGMA journal_mode=WAL", "PRAGMA busy_timeout=5000"),
        )
        try:
            yield conn
        finally:
            conn.close()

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

        with self._lock, self._connection() as conn:
            existing = conn.execute(
                f"SELECT {_RECORD_COLS} FROM user_api_keys WHERE key_hash = ?",
                (key_hash,),
            ).fetchone()
            if existing is not None:
                record = _row_to_record(existing)
                if record.revoked_at is None:
                    raise ApiKeyAlreadyExists(
                        "Mock User 模式下每个用户只有一个固定 API Key，请使用列表中的已有 Key"
                    )
                if not restore_revoked or record.user_id != user_id:
                    raise ApiKeyAlreadyExists("api key already exists")
                conn.execute(
                    """
                    UPDATE user_api_keys
                    SET name = ?, key_prefix = ?, key_suffix = ?, created_at = ?,
                        last_used_at = NULL, revoked_at = NULL, plaintext = ?
                    WHERE id = ? AND user_id = ?
                    """,
                    (
                        cleaned,
                        key_prefix,
                        key_suffix,
                        created_at.isoformat(),
                        plaintext,
                        record.id,
                        user_id,
                    ),
                )
                conn.commit()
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
                reusable = conn.execute(
                    f"""
                    SELECT {_RECORD_COLS} FROM user_api_keys
                    WHERE user_id = ? AND revoked_at IS NOT NULL AND plaintext IS NOT NULL
                    ORDER BY created_at DESC
                    LIMIT 1
                    """,
                    (user_id,),
                ).fetchone()
                if reusable is not None:
                    record = _row_to_record(reusable)
                    restored_plaintext = record.plaintext
                    if restored_plaintext:
                        restored_prefix = restored_plaintext[:MASK_PREFIX_LEN]
                        restored_suffix = restored_plaintext[-MASK_SUFFIX_LEN:]
                        conn.execute(
                            """
                            UPDATE user_api_keys
                            SET name = ?, key_prefix = ?, key_suffix = ?, created_at = ?,
                                last_used_at = NULL, revoked_at = NULL
                            WHERE id = ? AND user_id = ?
                            """,
                            (
                                cleaned,
                                restored_prefix,
                                restored_suffix,
                                created_at.isoformat(),
                                record.id,
                                user_id,
                            ),
                        )
                        conn.commit()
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
                conn.execute(
                    """
                    UPDATE user_api_keys SET revoked_at = ?
                    WHERE user_id = ? AND revoked_at IS NULL AND key_prefix != ?
                    """,
                    (created_at.isoformat(), user_id, KEY_V3_PREFIX),
                )
            active = conn.execute(
                "SELECT COUNT(*) FROM user_api_keys WHERE user_id = ? AND revoked_at IS NULL",
                (user_id,),
            ).fetchone()
            if int(active[0]) >= MAX_KEYS_PER_USER:
                raise ApiKeyQuotaExceeded(
                    f"已达上限 {MAX_KEYS_PER_USER} 个，请删除不再使用的 key 后重试"
                )
            try:
                conn.execute(
                    """
                    INSERT INTO user_api_keys
                      (id, user_id, name, key_hash, key_prefix, key_suffix, created_at,
                       last_used_at, revoked_at, plaintext)
                    VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)
                    """,
                    (
                        record_id,
                        user_id,
                        cleaned,
                        key_hash,
                        key_prefix,
                        key_suffix,
                        created_at.isoformat(),
                        plaintext,
                    ),
                )
            except sqlite3.IntegrityError as exc:
                raise ApiKeyAlreadyExists("api key already exists") from exc
            conn.commit()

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
        with self._lock, self._connection() as conn:
            cursor = conn.execute(
                """
                UPDATE user_api_keys SET revoked_at = ?
                WHERE user_id = ? AND revoked_at IS NULL AND key_prefix != ?
                """,
                (now, user_id, KEY_V3_PREFIX),
            )
            conn.commit()
            return int(cursor.rowcount)

    def rename(self, user_id: str, key_id: str, new_name: str) -> ApiKeyRecord:
        cleaned = new_name.strip()
        if not cleaned:
            raise ValueError("name must not be empty")
        if len(cleaned) > 50:
            raise ValueError("name must not exceed 50 chars")

        with self._lock, self._connection() as conn:
            cursor = conn.execute(
                """
                UPDATE user_api_keys SET name = ?
                WHERE id = ? AND user_id = ? AND revoked_at IS NULL
                """,
                (cleaned, key_id, user_id),
            )
            conn.commit()
            if cursor.rowcount == 0:
                raise ApiKeyNotFound(key_id)
            row = conn.execute(
                f"SELECT {_RECORD_COLS} FROM user_api_keys WHERE id = ?",
                (key_id,),
            ).fetchone()
        assert row is not None  # 刚 update 成功
        return _row_to_record(row)

    def revoke(self, user_id: str, key_id: str) -> None:
        # 新模型下用户可合法地 0 个 key（身份令牌由 blade-oauth v3 PAT 提供），
        # 故允许吊销最后一个本地 key——否则泄露的唯一 key 无法吊销。
        now = _now().isoformat()
        with self._lock, self._connection() as conn:
            cursor = conn.execute(
                """
                UPDATE user_api_keys SET revoked_at = ?
                WHERE id = ? AND user_id = ? AND revoked_at IS NULL
                """,
                (now, key_id, user_id),
            )
            conn.commit()
            if cursor.rowcount == 0:
                raise ApiKeyNotFound(key_id)

    def revoke_active_v2_keys(self) -> int:
        """启动迁移：吊销所有残留的活跃 ``sk-blade-v2-`` key 行。

        v2 已不再签发；遗留行若仍活跃，会被 middleware/socket 的 legacy 分支按 hash
        放行（绕过验签与过期校验）。启动时一次性吊销，杜绝该旁路。
        """
        now = _now().isoformat()
        with self._lock, self._connection() as conn:
            cursor = conn.execute(
                "UPDATE user_api_keys SET revoked_at = ? WHERE revoked_at IS NULL AND key_prefix = ?",
                (now, "sk-blade-v2-"),
            )
            conn.commit()
            return int(cursor.rowcount)

    def revoke_active_v3_keys(self) -> int:
        """吊销所有活跃 v3 key。仅供 revoke_stale_mock_keys 调用，详见其 docstring。"""
        now = _now().isoformat()
        with self._lock, self._connection() as conn:
            cursor = conn.execute(
                "UPDATE user_api_keys SET revoked_at = ? WHERE revoked_at IS NULL AND key_prefix = ?",
                (now, KEY_V3_PREFIX),
            )
            conn.commit()
            return int(cursor.rowcount)

    def touch_last_used(self, updates: dict[str, datetime]) -> None:
        """批量更新 ``last_used_at``。由 middleware 的 flush 协程调用。

        ``updates`` 是 ``{key_id: latest_ts}``；本方法尽力写入并 swallow 单条失败，
        因为它只更新统计字段，丢失个别样本不影响业务。
        """
        if not updates:
            return
        rows = [(_iso(when), key_id) for key_id, when in updates.items()]
        with self._lock, self._connection() as conn:
            conn.executemany(
                "UPDATE user_api_keys SET last_used_at = ? WHERE id = ?",
                rows,
            )
            conn.commit()

    # ---------- reading ----------

    def list_active(self, user_id: str) -> list[ApiKeyRecord]:
        with self._connection() as conn:
            rows = conn.execute(
                f"""
                SELECT {_RECORD_COLS} FROM user_api_keys
                WHERE user_id = ? AND revoked_at IS NULL
                ORDER BY created_at DESC
                """,
                (user_id,),
            ).fetchall()
        return [_row_to_record(row) for row in rows]

    def active_count(self, user_id: str) -> int:
        with self._connection() as conn:
            row = conn.execute(
                "SELECT COUNT(*) FROM user_api_keys WHERE user_id = ? AND revoked_at IS NULL",
                (user_id,),
            ).fetchone()
        return 0 if row is None else int(row[0])

    def get_active(self, user_id: str, key_id: str) -> ApiKeyRecord:
        with self._connection() as conn:
            row = conn.execute(
                f"""
                SELECT {_RECORD_COLS} FROM user_api_keys
                WHERE id = ? AND user_id = ? AND revoked_at IS NULL
                """,
                (key_id, user_id),
            ).fetchone()
        if row is None:
            raise ApiKeyNotFound(key_id)
        return _row_to_record(row)

    def first_active_plaintext(self, user_id: str) -> str | None:
        with self._connection() as conn:
            row = conn.execute(
                """
                SELECT plaintext FROM user_api_keys
                WHERE user_id = ? AND revoked_at IS NULL AND plaintext IS NOT NULL
                ORDER BY created_at ASC
                LIMIT 1
                """,
                (user_id,),
            ).fetchone()
        if row is None or row[0] is None:
            return None
        return str(row[0])

    def is_revoked_plaintext(self, plaintext: str) -> bool:
        """该 plaintext 是否对应一条**已吊销**的本地 key。

        用于 v3 鉴权路径：验签通过后，若 token 是本地自助 key 且已吊销则拒；
        blade-oauth 身份 PAT 从不入本地表，这里恒为 False（纯无状态、不可本地吊销）。
        """
        key_hash = _hash_key(plaintext)
        with self._connection() as conn:
            row = conn.execute(
                "SELECT 1 FROM user_api_keys WHERE key_hash = ? AND revoked_at IS NOT NULL",
                (key_hash,),
            ).fetchone()
        return row is not None

    def first_active_v3_plaintext(self, user_id: str) -> str | None:
        """Return the oldest active v3 PAT plaintext for a user."""
        with self._connection() as conn:
            row = conn.execute(
                """
                SELECT plaintext FROM user_api_keys
                WHERE user_id = ?
                  AND revoked_at IS NULL
                  AND plaintext IS NOT NULL
                  AND key_prefix = ?
                ORDER BY created_at ASC
                LIMIT 1
                """,
                (user_id, KEY_V3_PREFIX),
            ).fetchone()
        if row is None or row[0] is None:
            return None
        token = str(row[0])
        return token if token.startswith(KEY_V3_PREFIX) else None

    def lookup_by_plaintext(self, plaintext_key: str) -> ApiKeyRecord | None:
        """sha256 查表；未命中、不是本系统 key 或已撤销返回 None。"""
        if not plaintext_key or not plaintext_key.startswith(KEY_PREFIX):
            return None
        key_hash = _hash_key(plaintext_key)
        with self._connection() as conn:
            row = conn.execute(
                f"""
                SELECT {_RECORD_COLS} FROM user_api_keys
                WHERE key_hash = ? AND revoked_at IS NULL
                """,
                (key_hash,),
            ).fetchone()
        return None if row is None else _row_to_record(row)

    def get_by_id(self, key_id: str) -> ApiKeyRecord | None:
        """无 user_id 校验地按 id 查询；仅用于测试断言或 admin 工具。"""
        with self._connection() as conn:
            row = conn.execute(
                f"SELECT {_RECORD_COLS} FROM user_api_keys WHERE id = ?",
                (key_id,),
            ).fetchone()
        return None if row is None else _row_to_record(row)
