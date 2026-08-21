"""Last known / in-flight blade-os marketplace version observed per
software-factory project's *current* marketplace listing (docs/specs — AI
review-summary regeneration).

Why a listing-scoped, token-owned claim instead of a plain per-project
version CAS, and why the read-then-write steps below are all single
conditional ``UPDATE`` statements instead of "SELECT, decide in Python,
write" — several real failure modes had to be closed at once (found across
many rounds of review):

1. A claimed-but-never-finished attempt (process restarted, task crashed
   outside the code paths that release it) must not block retries forever
   — solved by a staleness window on the claim.
2. A slower, older-version task finishing *after* a faster, newer-version
   task must not overwrite the newer task's already-published result with
   stale data — solved by requiring an ownership check right before the
   remote write, not just at trigger time (see ``market_version_lock``).
3. Two different claims for the *same* version number (the original attempt
   plus a reclaim after it went stale) must be distinguishable, or the
   original attempt — still alive, just slow — can wake up believing it's
   still the owner of a claim that was actually handed to someone else.
   Comparing only the version number can't tell them apart; a fresh opaque
   token minted on every claim can.
4. A project's service can be torn down and redeployed/republished under a
   brand new listing (new service/listing identity, version sequence
   restarting from 1). Tracking scoped only to ``project_id`` would let the
   old listing's ``last_known_version`` keep blocking the new listing
   forever. Scoping to ``(project_id, listing_id)`` and resetting on a
   listing_id mismatch fixes this.
5. Multiple ba instances (``cluster_mode/``) can concurrently touch the same
   project's row: the gateway routes by *user_id* stickiness, and a project
   can have several collaborators (``AgentBoardProjectMember``) — so two
   different collaborators' sessions land on two different instances, and
   both can end up racing to claim/complete for the same project. A plain
   "SELECT the row, decide in Python, write it back" pattern is a classic
   lost-update race across processes: two instances can both read the same
   pre-update state, both decide independently, and the later commit wins
   regardless of which claim is actually newer/valid. Every write here is
   instead a single ``UPDATE ... WHERE <condition>`` statement so the
   database evaluates the condition and applies the write atomically — no
   process-local lock can substitute for this, because the race is between
   *different processes'* reads, not concurrent access within one process.
"""

from __future__ import annotations

import asyncio
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from typing import AsyncIterator

import sqlalchemy as sa
from sqlalchemy.pool import NullPool

from .. import db
from ..db_models import AgentBoardProjectMarketVersion as _Row


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class ProjectMarketVersionStoreMixin:
    """Methods mixed into :class:`AgentBoardStore`."""

    def get_last_known_market_version(self, project_id: int, listing_id: str) -> int | None:
        with self._sessionmaker() as session:
            row = session.execute(
                sa.select(_Row).where(_Row.project_id == project_id)
            ).scalar_one_or_none()
        if row is None or row.listing_id != listing_id:
            return None  # 没记录过,或者记录的是另一个(已经被替换掉的)listing
        return int(row.last_known_version) if row.last_known_version is not None else None

    def try_claim_market_version(
        self, project_id: int, listing_id: str, version: int, *, stale_after_seconds: float
    ) -> str | None:
        """决定这次轮询要不要为 ``(listing_id, version)`` 触发一次评价总结
        重算。认领成功时返回一个新铸造的不透明 token(调用方原样带着它走
        完 ``is_market_version_still_claimed``/``complete_market_version``/
        ``release_market_version_claim`` 全程),失败返回 None。

        ``listing_id`` 跟当前记录的不一致(含从没记录过)时,当作"这是一个
        全新的市场条目、之前的追踪状态全部作废"处理,不受旧 listing 遗留
        版本号的影响——不然服务被拆除重建后,新 listing 的版本号从 1 重新
        计数,会被旧 listing 留下的、数值更大的 last_known_version 永远
        挡住。

        同一 listing 内,拒绝(返回 None)的两种情况:
        - ``last_known_version`` 已经 >= version——这个版本或更新的版本
          已经成功处理完了。
        - 已经有一个 pending 认领 >= version 且还没过期——有任务正在处理
          这个版本或更新的版本,让它去跑。

        过期的 pending(大概率是进程重启,或者任务崩在了 except 覆盖不到
        的地方)当它没发生过,可以被重新认领——每次认领(含同一版本号的
        重新认领)都铸造一个全新的 token,新旧两次认领因此可以被精确
        区分,不会出现"原任务醒过来后误以为自己还是 owner"的情况。

        两条 ``UPDATE ... WHERE`` 语句(listing 不一致 / 同 listing 递增
        比较)各自是数据库层面的原子条件写——见模块 docstring 第 5 点,这
        是跨进程/跨实例(cluster_mode 多个 ba 实例)安全所必须的,不能退化
        成"先 SELECT、Python 里判断、再写回去"。
        """
        now = datetime.now(timezone.utc)
        now_iso = now.isoformat()
        token = uuid.uuid4().hex
        stale_before = (now - timedelta(seconds=stale_after_seconds)).isoformat()
        with self._lock, self._sessionmaker() as session:
            existing = session.execute(
                sa.select(_Row.project_id).where(_Row.project_id == project_id)
            ).scalar_one_or_none()
            if existing is None:
                session.add(
                    _Row(
                        project_id=project_id,
                        listing_id=listing_id,
                        last_known_version=None,
                        pending_version=version,
                        pending_token=token,
                        pending_started_at=now_iso,
                        updated_at=now_iso,
                    )
                )
                try:
                    session.commit()
                    return token
                except sa.exc.IntegrityError:
                    # 两个进程/实例同时判断出"这一行还不存在"、都尝试插入——
                    # 主键约束会让其中一次提交失败,不该让这个冲突变成一次
                    # 未处理异常往上传(get_blade_os_deploy 是状态轮询接口,
                    # 不该因为这个直接 500)。但也不能就此直接放弃返回 None:
                    # 谁的 insert 先提交成功纯粹是偶然的时序,跟版本号大小
                    # 无关——如果这次(版本号更大)恰好后到达,直接放弃会让
                    # 更新的版本永远不会被处理。回滚后不 return,往下走
                    # "行已存在"的条件 UPDATE 分支,用真正的版本号比较去
                    # 决定这次能不能顶替刚插入的那一行。
                    session.rollback()

            # listing 不一致(含记录的是 None,理论上不会发生,因为上面刚
            # 处理完 row 不存在的情况,这里是防御性覆盖)——全新序列,无
            # 条件重置整行状态。
            result = session.execute(
                sa.update(_Row)
                .where(_Row.project_id == project_id)
                .where(sa.or_(_Row.listing_id.is_(None), _Row.listing_id != listing_id))
                .values(
                    listing_id=listing_id,
                    last_known_version=None,
                    pending_version=version,
                    pending_token=token,
                    pending_started_at=now_iso,
                    updated_at=now_iso,
                )
            )
            if result.rowcount > 0:
                session.commit()
                return token
            session.rollback()

            # 同一 listing——严格递增比较,整个条件判断 + 写入是同一条
            # UPDATE 语句,数据库对目标行求值 WHERE 子句期间天然持有行锁,
            # 跨进程/跨实例并发的多次这样的 UPDATE 会被数据库串行化。
            result = session.execute(
                sa.update(_Row)
                .where(_Row.project_id == project_id)
                .where(_Row.listing_id == listing_id)
                .where(sa.or_(_Row.last_known_version.is_(None), _Row.last_known_version < version))
                .where(
                    sa.or_(
                        _Row.pending_version.is_(None),
                        _Row.pending_version < version,
                        _Row.pending_started_at < stale_before,
                    )
                )
                .values(
                    pending_version=version,
                    pending_token=token,
                    pending_started_at=now_iso,
                    updated_at=now_iso,
                )
            )
            if result.rowcount > 0:
                session.commit()
                return token
            session.rollback()
            return None

    def is_market_version_still_claimed(
        self, project_id: int, listing_id: str, version: int, token: str
    ) -> bool:
        """真正回写(耗时最长的一步——生成总结之后、PATCH 之前)前的校验:
        这次认领是否还是当前 pending 的那个,精确匹配 listing/version/token
        三者。返回 False 时调用方应该放弃,不能拿这份可能已经过期的结果
        去覆盖更新版本已经写好的内容,也不能被"版本号凑巧相同但其实是
        另一次重新认领"的假象骗过。"""
        with self._sessionmaker() as session:
            row = session.execute(
                sa.select(_Row).where(_Row.project_id == project_id)
            ).scalar_one_or_none()
        return (
            row is not None
            and row.listing_id == listing_id
            and row.pending_version == version
            and row.pending_token == token
        )

    def complete_market_version(
        self, project_id: int, listing_id: str, version: int, token: str
    ) -> None:
        """任务真正跑完最后一步(成功回写,或者"没评价可总结"这类不用重试
        的提前退出)才调。只有当前 pending 仍然精确匹配自己这次认领的
        (listing_id, version, token) 才生效——``last_known_version`` 只在
        同一 listing 内升不降,清空 pending。三者有任一不匹配(listing 被
        替换、version 被更新的认领顶替、或者 token 对不上——说明这是一次
        已经作废的重新认领)都什么都不做。

        单条 ``UPDATE ... WHERE`` + ``CASE`` 表达式做到"匹配才生效、
        last_known_version 只升不降"这两件事的原子性,不做"先 SELECT
        再判断再写回"——原因同 ``try_claim_market_version``。"""
        now = _now_iso()
        with self._lock, self._sessionmaker() as session:
            session.execute(
                sa.update(_Row)
                .where(_Row.project_id == project_id)
                .where(_Row.listing_id == listing_id)
                .where(_Row.pending_version == version)
                .where(_Row.pending_token == token)
                .values(
                    last_known_version=sa.case(
                        (
                            sa.or_(_Row.last_known_version.is_(None), _Row.last_known_version < version),
                            version,
                        ),
                        else_=_Row.last_known_version,
                    ),
                    pending_version=None,
                    pending_token=None,
                    pending_started_at=None,
                    updated_at=now,
                )
            )
            session.commit()

    def release_market_version_claim(
        self, project_id: int, listing_id: str, version: int, token: str
    ) -> None:
        """任务失败(拉取/生成/回写任一步,或者中途抛异常)时调,用来加速
        重试——不必等 ``try_claim_market_version`` 的过期窗口。校验规则
        跟 ``complete_market_version`` 一致:三者精确匹配才清空 pending,
        不会影响期间可能已经被更新版本(或者同版本号的重新认领)顶替掉的
        在途认领。"""
        now = _now_iso()
        with self._lock, self._sessionmaker() as session:
            session.execute(
                sa.update(_Row)
                .where(_Row.project_id == project_id)
                .where(_Row.listing_id == listing_id)
                .where(_Row.pending_version == version)
                .where(_Row.pending_token == token)
                .values(
                    pending_version=None,
                    pending_token=None,
                    pending_started_at=None,
                    updated_at=now,
                )
            )
            session.commit()

    @asynccontextmanager
    async def market_version_lock(self, project_id: int) -> AsyncIterator[None]:
        """给 ``PublishService`` 的"校验认领是否仍然有效 → PATCH 回写
        blade-os → 落库 complete"这段关键区间用的互斥锁——数据库层面的
        条件 UPDATE(见上面几个方法)保证了 marker/token 这些"记账状态"
        本身的原子性,但管不了"两个进程各自发起的 PATCH 请求谁先谁后
        到达 blade-os"这件事;没有这把锁,版本号更小、执行更慢的一次
        PATCH 完全可能在版本号更大的那次已经写完之后才发出并覆盖它。

        PG 模式:用会话级 ``pg_advisory_lock``(不是 xact 版本——这段区间
        横跨一次网络请求,不能包进数据库事务里),独占一个连接,持有到
        显式 unlock。这个连接必须来自专用的 ``NullPool`` engine,不能从
        共享的应用连接池(``host/db.py`` 配的是 5+5,本来就紧张)借——
        好几个 project 同时在重算评价总结时,各自都要横跨一次网络请求
        占住一个连接,借用共享池会把它耗尽,拖累跟这件事完全无关的
        session/auth/project 数据库操作(照抄 ``_run_alembic_upgrade`` 那
        条 advisory lock 路径的既有做法)。SQLite 模式:退化成进程内
        ``asyncio.Lock``——SQLite 部署形态本身就是单机单进程,不存在跨
        实例竞态。"""
        is_pg = await self._market_version_dialect_is_pg()
        if not is_pg:
            lock = self._market_version_local_locks.setdefault(project_id, asyncio.Lock())
            async with lock:
                yield
            return

        def _connect() -> sa.Connection:
            lock_engine = self._market_version_lock_engine
            if lock_engine is None:
                url = db.resolve_database_url(self._db_path)
                lock_engine = sa.create_engine(url, poolclass=NullPool)
                self._market_version_lock_engine = lock_engine
            return lock_engine.connect()

        conn = await asyncio.to_thread(_connect)
        try:
            await asyncio.to_thread(
                conn.execute,
                sa.text("SELECT pg_advisory_lock(:k, :pid)"),
                {"k": db.PG_MARKET_REVIEW_SUMMARY_LOCK_KEY, "pid": project_id},
            )
            yield
        finally:
            try:
                await asyncio.to_thread(
                    conn.execute,
                    sa.text("SELECT pg_advisory_unlock(:k, :pid)"),
                    {"k": db.PG_MARKET_REVIEW_SUMMARY_LOCK_KEY, "pid": project_id},
                )
            finally:
                await asyncio.to_thread(conn.close)

    async def _market_version_dialect_is_pg(self) -> bool:
        def _check() -> bool:
            with self._sessionmaker() as session:
                return session.get_bind().dialect.name == "postgresql"

        return await asyncio.to_thread(_check)
