"""手机设备台账与用户级接入密钥。

三件事是这个模块存在的全部理由，也是它的边界：

1. **设备身份是 ``serial``，不是名字。** 原型按 ``Build.MODEL`` 认设备，两台同
   型号手机接入时后一台会把前一台顶掉；名字只给人看，同名时追加序号。
2. **接入密钥是用户级的，和连电脑用的是同一个模型**（``daemon.key``）：用户在
   设置页看到它、可以作废，没作废就一直有效。手机第一次带着它连上来时自动登记
   这台设备——不需要连接码，也不需要预先配对。
3. **一台手机同一时刻只服务一个会话。** 会话绑定直接放在设备行上；别的会话要
   用它，就先把上一个会话的绑定让出来。

**密钥明文不进这张表**：它存在 ``user_preferences`` 的 ``phone.key`` 里（与
``daemon.key`` 同一层），``phone_devices`` 只记设备事实。这样「作废密钥」是一次
偏好写入，不需要遍历设备，也不会让已经登记的设备失去身份。

在线状态**不在这里判定**：它由隧道服务当前的设备列表回答（见路由层），比库里
的心跳时间准，也符合用户真正关心的问题——「adb 到底能不能连上」。
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

import secrets
import threading
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

import sqlalchemy as sa
from sqlalchemy.orm import Session

from blade_agent.host import db

from ._adb_crypto import generate_adb_keypair
from .auth import UserDB
from .db_models import PhoneDeviceRow

ID_PREFIX = "pmd_"
#: 手机专用前缀：和电脑的 ``dk_`` 区分开，用户一眼能看出手里这把是哪一类设备的。
KEY_PREFIX = "pk_"
#: 接入密钥是**给人手抄的**：12 位、去掉 0/O/1/I/L 这些在手机键盘上看不出区别的
#: 字符。熵足够挡住在线的暴力尝试（32^12 ≈ 1.15e18），又不至于让用户对着屏幕
#: 抄二十几个十六进制字符。
KEY_LENGTH = 12
_KEY_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
#: 用户偏好里的键；与 ``daemon.key`` 同一层，按 user_id 隔离。
PREF_KEY = "phone.key"
#: 沙盒里 adb 与手机之间用的认证密钥对。
#:
#: 手机认的是**这把 key**，不是"哪台电脑"。所以它必须跨沙盒稳定：每次沙盒重建
#: 都换一对，用户就得在手机上重新点一次授权，等于每次都要处理一个技术弹窗。
#: 用户级复用（见 ``get_or_create_adb_key``）解决的就是这件事。
PREF_ADB_KEY = "phone.adb_key"
PREF_ADB_KEY_PUB = "phone.adb_key_pub"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(moment: datetime) -> str:
    return moment.isoformat()


def new_key() -> str:
    """生成一把接入密钥：``pk_`` + 12 位手输友好的字符。"""
    return KEY_PREFIX + "".join(secrets.choice(_KEY_ALPHABET) for _ in range(KEY_LENGTH))




def safe_label(text: str, fallback: str) -> str:
    """剥掉控制字符并去掉斜杠。

    label 来自手机上报的型号名，是外部输入；它会被放进 ``/phones/{id}`` 之外的
    展示位、也会被 CLI 打印。斜杠会让路径参数匹配不上，控制字符能改写终端。
    """
    cleaned = "".join(ch for ch in text if ch.isprintable() or ch == " ").strip()
    cleaned = cleaned.replace("/", "-").replace("\\", "-")
    return cleaned or fallback


@dataclass(frozen=True)
class PhoneDevice:
    id: str
    user_id: str
    serial: str
    label: str
    model: str | None
    android_version: str | None
    session_id: str | None
    enabled_at: str | None
    created_at: str
    last_seen_at: str | None


_COLUMNS = (
    PhoneDeviceRow.id,
    PhoneDeviceRow.user_id,
    PhoneDeviceRow.serial,
    PhoneDeviceRow.label,
    PhoneDeviceRow.model,
    PhoneDeviceRow.android_version,
    PhoneDeviceRow.session_id,
    PhoneDeviceRow.enabled_at,
    PhoneDeviceRow.created_at,
    PhoneDeviceRow.last_seen_at,
)


def _row_to_device(row: Sequence[Any]) -> PhoneDevice:
    return PhoneDevice(
        id=str(row[0]),
        user_id=str(row[1]),
        serial=str(row[2]),
        label=str(row[3]),
        model=row[4],
        android_version=row[5],
        session_id=row[6],
        enabled_at=row[7],
        created_at=str(row[8]),
        last_seen_at=row[9],
    )




class PhoneDeviceStore:
    """``phone_devices`` 的读写，以及用户级接入密钥。线程安全。"""

    def __init__(self, db_path: Path) -> None:
        self._sessionmaker = db.get_sessionmaker(db_path)
        self._user_db = UserDB(db_path)
        self._lock = threading.Lock()

    def _session(self) -> Session:
        return self._sessionmaker()

    # ------------------------------------------------------------ 接入密钥

    def get_key(self, user_id: str) -> str | None:
        """用户当前的接入密钥；没有或已作废时返回 None。"""
        return self._user_db.get_preference(user_id, PREF_KEY) or None

    def get_or_create_key(self, user_id: str) -> str:
        """已有就原样返回，没有才补一个。

        与 ``daemon_store.DaemonStore.get_or_create_key`` 同一个语义：**绝不轮换**。
        设置页每次打开都会取一次密钥，如果这里重新生成，用户已经配好的手机就会
        集体掉线。作废是用户显式动作（见 :meth:`revoke_key`），不是取的时候顺手做。

        分两步 CAS 处理三种行状态：不存在→插入；存在但被作废成空串→原子替换；
        并发下别人先写好→读回赢家写的值，多调用方收敛到同一个。
        """
        existing = self.get_key(user_id)
        if existing:
            return existing
        plaintext = new_key()
        if self._user_db.compare_and_set_preference(user_id, PREF_KEY, None, plaintext):
            return plaintext
        if self._user_db.compare_and_set_preference(user_id, PREF_KEY, "", plaintext):
            return plaintext
        winner = self.get_key(user_id)
        return winner or plaintext

    def get_adb_keypair(self, user_id: str) -> tuple[str, str] | None:
        """用户当前用于沙盒 adb 的 (私钥, 公钥)；没有返回 None。"""
        private = self._user_db.get_preference(user_id, PREF_ADB_KEY)
        public = self._user_db.get_preference(user_id, PREF_ADB_KEY_PUB)
        if not private or not public:
            return None
        return private, public

    def get_or_create_adb_keypair(self, user_id: str) -> tuple[str, str]:
        """拿到用户的 adb 密钥对，没有就生成一对并**永久复用**。

        跟接入密钥一样绝不隐式轮换：轮换等于让手机上已有的授权失效，用户下次
        连手机时会看到一个"是否允许 USB 调试"的弹窗，而他并没有做任何改变。

        生成用纯 Python 的 RSA 实现（``_adb_crypto``），因为 adb 的密钥格式是
        PKCS#1 PEM + 一段自定义的 base64 公钥，标准库里没有现成的编码器。
        """
        existing = self.get_adb_keypair(user_id)
        if existing is not None:
            return existing

        private_pem, public_b64 = generate_adb_keypair()
        # 先写私钥再写公钥：读到私钥但没公钥的中间态会走下一行的重读，不会
        # 返回半个 keypair。
        self._user_db.set_preference(user_id, PREF_ADB_KEY, private_pem)
        self._user_db.set_preference(user_id, PREF_ADB_KEY_PUB, public_b64)
        winner = self.get_adb_keypair(user_id)
        return winner or (private_pem, public_b64)

    def revoke_key(self, user_id: str) -> None:
        """作废：写空串。已经连着的手机在下次重连时被拒。"""
        self._user_db.set_preference(user_id, PREF_KEY, "")

    def reset_key(self, user_id: str) -> str:
        """换一把新密钥并作废旧的（用户点「重置」）。返回新明文。"""
        plaintext = new_key()
        self._user_db.set_preference(user_id, PREF_KEY, plaintext)
        return plaintext

    def verify_key(self, key: str) -> str | None:
        """把密钥换成 user_id；无效返回 None。

        与 ``daemon_store.DaemonStore.verify_key`` 同一个做法：按偏好值精确匹配。
        调用方一律回 401，不区分「密钥错」和「设备不存在」。
        """
        text = (key or "").strip()
        if not text.startswith(KEY_PREFIX):
            return None
        with self._session() as s:
            from .db_models import UserPreference

            row = s.execute(
                sa.select(UserPreference.user_id).where(
                    UserPreference.key == PREF_KEY,
                    UserPreference.value == text,
                )
            ).first()
        return str(row[0]) if row is not None else None

    def ensure_device(
        self,
        user_id: str,
        *,
        serial: str,
        label: str,
        model: str | None,
        android_version: str | None,
    ) -> PhoneDevice:
        """密钥通过之后登记这台手机；已有则只刷新型号/版本与最后在线时间。

        **不重命名**：用户可能已经把它改成「小王的手机」，重连不该把名字改回机型名。
        重复调用是幂等的——手机每次重连都会走这条路径。
        """
        now = _now()
        with self._lock, self._session() as s:
            device = self._upsert_device_locked(
                s,
                user_id=user_id,
                serial=serial,
                label=label,
                model=model,
                android_version=android_version,
                now=now,
            )
            s.commit()
        return device

    # ------------------------------------------------------------ 设备

    def _upsert_device_locked(
        self,
        s: Session,
        *,
        user_id: str,
        serial: str,
        label: str,
        model: str | None,
        android_version: str | None,
        now: datetime,
    ) -> PhoneDevice:
        """按 (user_id, serial) 新增或更新一台设备。

        复用时**不重命名**：用户可能已经把它改成「小王的手机」，重连不该把名字
        改回机型名。只刷新型号/版本/摘要。
        """
        existing = s.execute(
            sa.select(*_COLUMNS).where(
                PhoneDeviceRow.user_id == user_id,
                PhoneDeviceRow.serial == serial,
            )
        ).first()
        if existing is not None:
            device_id = str(existing[0])
            s.execute(
                sa.update(PhoneDeviceRow)
                .where(PhoneDeviceRow.id == device_id)
                .values(
                    model=model,
                    android_version=android_version,
                    last_seen_at=_iso(now),
                )
            )
            refreshed = s.execute(
                sa.select(*_COLUMNS).where(PhoneDeviceRow.id == device_id)
            ).first()
            assert refreshed is not None
            return _row_to_device(refreshed)

        device_id = f"{ID_PREFIX}{uuid.uuid4().hex[:12]}"
        label = self._unique_label_locked(s, user_id, safe_label(label, serial))
        # insert + select：pending 的 ORM 对象在 autoflush 之前查不到，显式写入
        # 让下面的回读拿到的就是这次插的行。
        s.execute(
            sa.insert(PhoneDeviceRow).values(
                id=device_id,
                user_id=user_id,
                serial=serial,
                label=label,
                model=model,
                android_version=android_version,
                session_id=None,
                enabled_at=None,
                created_at=_iso(now),
                last_seen_at=_iso(now),
            )
        )
        row = s.execute(sa.select(*_COLUMNS).where(PhoneDeviceRow.id == device_id)).first()
        assert row is not None
        return _row_to_device(row)

    @staticmethod
    def _unique_label_locked(s: Session, user_id: str, base: str) -> str:
        """同名时追加 ``(2)``、``(3)``…，而不是让两台手机看起来是同一台。"""
        taken = {
            str(row[0])
            for row in s.execute(
                sa.select(PhoneDeviceRow.label).where(PhoneDeviceRow.user_id == user_id)
            ).all()
        }
        if base not in taken:
            return base
        for suffix in range(2, 1000):
            candidate = f"{base} ({suffix})"
            if candidate not in taken:
                return candidate
        return f"{base} ({uuid.uuid4().hex[:6]})"

    def list_devices(self, user_id: str) -> list[PhoneDevice]:
        with self._session() as s:
            rows = s.execute(
                sa.select(*_COLUMNS)
                .where(PhoneDeviceRow.user_id == user_id)
                .order_by(PhoneDeviceRow.created_at.asc(), PhoneDeviceRow.id.asc())
            ).all()
        return [_row_to_device(r) for r in rows]

    def get_device(self, phone_id: str, user_id: str) -> PhoneDevice | None:
        with self._session() as s:
            row = s.execute(
                sa.select(*_COLUMNS).where(
                    PhoneDeviceRow.id == phone_id,
                    PhoneDeviceRow.user_id == user_id,
                )
            ).first()
        return _row_to_device(row) if row else None

    def find_by_serial(self, user_id: str, serial: str) -> PhoneDevice | None:
        with self._session() as s:
            row = s.execute(
                sa.select(*_COLUMNS).where(
                    PhoneDeviceRow.user_id == user_id,
                    PhoneDeviceRow.serial == serial,
                )
            ).first()
        return _row_to_device(row) if row else None

    def claim_device(
        self,
        key: str,
        *,
        serial: str,
        label: str,
        model: str | None,
        android_version: str | None,
    ) -> PhoneDevice | None:
        """用接入密钥登记并返回这台手机；密钥无效返回 None。

        这是手机进入系统的**唯一**入口：密钥属于用户，设备登记在密钥通过的
        那一刻发生。不需要连接码，也不需要预先配对——用户把设置页里的密钥填进
        App，第一次连上来就完成了登记。
        """
        user_id = self.verify_key(key)
        if user_id is None:
            return None
        if not serial.strip():
            return None
        return self.ensure_device(
            user_id,
            serial=serial.strip(),
            label=label,
            model=model,
            android_version=android_version,
        )

    def touch(self, phone_id: str) -> None:
        """记录一次隧道接入。不逐帧更新：这条只用于诊断。"""
        with self._lock, self._session() as s:
            s.execute(
                sa.update(PhoneDeviceRow)
                .where(PhoneDeviceRow.id == phone_id)
                .values(last_seen_at=_iso(_now()))
            )
            s.commit()

    def set_session(self, phone_id: str, user_id: str, session_id: str | None) -> PhoneDevice | None:
        """把设备绑定到会话（或解除绑定）。

        绑定是**独占**的：一台手机同一时刻只服务一个会话。别的会话启用它时，
        绑定直接让过来——同时把上一个会话的状态体现在它会话列表里消失，这比让
        两个会话抢同一个 adb 设备诚实。
        """
        now = _now()
        with self._lock, self._session() as s:
            row = s.execute(
                sa.select(PhoneDeviceRow.id).where(
                    PhoneDeviceRow.id == phone_id,
                    PhoneDeviceRow.user_id == user_id,
                )
            ).first()
            if row is None:
                return None
            s.execute(
                sa.update(PhoneDeviceRow)
                .where(PhoneDeviceRow.id == phone_id)
                .values(
                    session_id=session_id,
                    enabled_at=_iso(now) if session_id else None,
                )
            )
            s.commit()
        return self.get_device(phone_id, user_id)

    def is_enabled_for(self, phone_id: str, session_id: str) -> bool:
        with self._session() as s:
            row = s.execute(
                sa.select(PhoneDeviceRow.session_id).where(PhoneDeviceRow.id == phone_id)
            ).first()
        return bool(row is not None and row[0] == session_id)

    def delete_device(self, phone_id: str, user_id: str) -> bool:
        with self._lock, self._session() as s:
            result = s.execute(
                sa.delete(PhoneDeviceRow).where(
                    PhoneDeviceRow.id == phone_id,
                    PhoneDeviceRow.user_id == user_id,
                )
            )
            s.commit()
            # rowcount 不在 SQLAlchemy 的公开类型里（取决于后端和语句类型），
            # 但这里只关心"有没有真的删掉一行"。
            return bool(getattr(result, "rowcount", 0))

    def delete_by_session(self, session_id: str) -> int:
        """会话删除时解除绑定（设备本身留着，用户下次可以再启用）。"""
        with self._lock, self._session() as s:
            result = s.execute(
                sa.update(PhoneDeviceRow)
                .where(PhoneDeviceRow.session_id == session_id)
                .values(session_id=None, enabled_at=None)
            )
            s.commit()
            return int(getattr(result, "rowcount", 0) or 0)


def _expires_after(expires_at: str, now: datetime) -> bool:
    try:
        moment = datetime.fromisoformat(expires_at)
    except ValueError:
        return False
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment > now
