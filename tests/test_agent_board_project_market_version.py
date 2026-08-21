from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
import sqlalchemy as sa
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from blade_agent.host.agent_board import AgentBoardStore
from blade_agent.host.db_models import AgentBoardProjectMarketVersion

_L1 = "listing-1"
_L2 = "listing-2"


def _make_project(store: AgentBoardStore, *, workspace_path: str = ""):
    return store.create(
        user_id="u1", name="Board A", description="", workspace_path=workspace_path,
        create_mode="blank",
    )


def _backdate_pending(store: AgentBoardStore, project_id: int, *, seconds_ago: float) -> None:
    """把这个 project 的 pending 认领时间往回改,模拟"认领了但一直没
    complete/release,过了很久"的场景——不用真的 sleep 来测超时。"""
    started_at = (datetime.now(timezone.utc) - timedelta(seconds=seconds_ago)).isoformat()
    with store._sessionmaker() as session:  # noqa: SLF001 - 白盒测试,直接改底层行
        row = session.execute(
            sa.select(AgentBoardProjectMarketVersion).where(
                AgentBoardProjectMarketVersion.project_id == project_id
            )
        ).scalar_one()
        row.pending_started_at = started_at
        session.commit()


def test_first_claim_succeeds_and_marks_pending(tmp_path: Path) -> None:
    store = AgentBoardStore(tmp_path / "sessions.db")
    project = _make_project(store)
    assert store.get_last_known_market_version(project.id, _L1) is None
    token = store.try_claim_market_version(project.id, _L1, 1, stale_after_seconds=300)
    assert token is not None
    assert store.is_market_version_still_claimed(project.id, _L1, 1, token) is True
    assert store.get_last_known_market_version(project.id, _L1) is None  # 认领≠完成


def test_same_version_cannot_be_claimed_twice(tmp_path: Path) -> None:
    store = AgentBoardStore(tmp_path / "sessions.db")
    project = _make_project(store)
    assert store.try_claim_market_version(project.id, _L1, 1, stale_after_seconds=300) is not None
    assert store.try_claim_market_version(project.id, _L1, 1, stale_after_seconds=300) is None


def test_newer_version_can_be_claimed_over_pending_older_one(tmp_path: Path) -> None:
    store = AgentBoardStore(tmp_path / "sessions.db")
    project = _make_project(store)
    token1 = store.try_claim_market_version(project.id, _L1, 1, stale_after_seconds=300)
    token2 = store.try_claim_market_version(project.id, _L1, 2, stale_after_seconds=300)
    assert token1 is not None
    assert token2 is not None
    assert store.is_market_version_still_claimed(project.id, _L1, 1, token1) is False  # 被 2 顶替了
    assert store.is_market_version_still_claimed(project.id, _L1, 2, token2) is True


def test_completed_version_blocks_older_and_equal_claims(tmp_path: Path) -> None:
    store = AgentBoardStore(tmp_path / "sessions.db")
    project = _make_project(store)
    token = store.try_claim_market_version(project.id, _L1, 2, stale_after_seconds=300)
    store.complete_market_version(project.id, _L1, 2, token)
    assert store.get_last_known_market_version(project.id, _L1) == 2
    assert store.try_claim_market_version(project.id, _L1, 2, stale_after_seconds=300) is None
    assert store.try_claim_market_version(project.id, _L1, 1, stale_after_seconds=300) is None
    assert store.try_claim_market_version(project.id, _L1, 3, stale_after_seconds=300) is not None


def test_complete_ignored_when_claim_was_superseded(tmp_path: Path) -> None:
    """version 1 认领后被 version 2 顶替,version 1 的任务这时候才跑完调
    complete——不该生效,不能把已经存在的、更新的完成状态覆盖/绕过。"""
    store = AgentBoardStore(tmp_path / "sessions.db")
    project = _make_project(store)
    token1 = store.try_claim_market_version(project.id, _L1, 1, stale_after_seconds=300)
    token2 = store.try_claim_market_version(project.id, _L1, 2, stale_after_seconds=300)
    store.complete_market_version(project.id, _L1, 2, token2)

    store.complete_market_version(project.id, _L1, 1, token1)  # 过期结果,应该被忽略

    assert store.get_last_known_market_version(project.id, _L1) == 2  # 没被 1 倒退
    # complete(2) 已经把 pending 清空了;这次多余的 complete(1) 不该把 pending
    # 错误地设成 1——用 1/token1 去查"仍在认领中"应该是 False。
    assert store.is_market_version_still_claimed(project.id, _L1, 1, token1) is False


def test_release_lets_same_version_be_reclaimed_immediately(tmp_path: Path) -> None:
    store = AgentBoardStore(tmp_path / "sessions.db")
    project = _make_project(store)
    token1 = store.try_claim_market_version(project.id, _L1, 1, stale_after_seconds=300)
    store.release_market_version_claim(project.id, _L1, 1, token1)
    assert store.is_market_version_still_claimed(project.id, _L1, 1, token1) is False
    assert store.try_claim_market_version(project.id, _L1, 1, stale_after_seconds=300) is not None


def test_release_ignored_when_claim_was_superseded(tmp_path: Path) -> None:
    """version 1 失败去 release 时,如果 pending 已经被 version 2 顶替,不该
    把 version 2 的在途认领清掉。"""
    store = AgentBoardStore(tmp_path / "sessions.db")
    project = _make_project(store)
    token1 = store.try_claim_market_version(project.id, _L1, 1, stale_after_seconds=300)
    token2 = store.try_claim_market_version(project.id, _L1, 2, stale_after_seconds=300)

    store.release_market_version_claim(project.id, _L1, 1, token1)  # 该被忽略

    assert store.is_market_version_still_claimed(project.id, _L1, 2, token2) is True


def test_stale_pending_claim_can_be_reclaimed(tmp_path: Path) -> None:
    """认领了但一直没有 complete/release(进程重启 / 崩在 except 覆盖不到
    的地方)超过阈值就当没发生过,允许重新认领同一个版本——不会永久卡死。"""
    store = AgentBoardStore(tmp_path / "sessions.db")
    project = _make_project(store)
    store.try_claim_market_version(project.id, _L1, 1, stale_after_seconds=300)
    _backdate_pending(store, project.id, seconds_ago=301)

    assert store.try_claim_market_version(project.id, _L1, 1, stale_after_seconds=300) is not None


def test_fresh_pending_claim_cannot_be_reclaimed(tmp_path: Path) -> None:
    store = AgentBoardStore(tmp_path / "sessions.db")
    project = _make_project(store)
    store.try_claim_market_version(project.id, _L1, 1, stale_after_seconds=300)
    _backdate_pending(store, project.id, seconds_ago=10)  # 远没到 300s 的阈值

    assert store.try_claim_market_version(project.id, _L1, 1, stale_after_seconds=300) is None


def test_reclaimed_stale_version_gets_a_distinct_token(tmp_path: Path) -> None:
    """原任务只是慢(LLM 调用超过认领的过期窗口,不算真的死了),下一次
    轮询把同一个版本号重新认领出去——两次认领的 token 必须不同,原任务
    才能在自己醒过来时,通过 token 不匹配发现自己已经不是当前 owner
    了(单纯比较版本号做不到:两次认领的版本号是同一个数字)。"""
    store = AgentBoardStore(tmp_path / "sessions.db")
    project = _make_project(store)
    original_token = store.try_claim_market_version(project.id, _L1, 1, stale_after_seconds=300)
    _backdate_pending(store, project.id, seconds_ago=301)
    reclaimed_token = store.try_claim_market_version(project.id, _L1, 1, stale_after_seconds=300)

    assert original_token is not None
    assert reclaimed_token is not None
    assert original_token != reclaimed_token
    # 原任务醒过来后拿自己手里的旧 token 去查,应该被判定"已经不是 owner"了。
    assert store.is_market_version_still_claimed(project.id, _L1, 1, original_token) is False
    assert store.is_market_version_still_claimed(project.id, _L1, 1, reclaimed_token) is True

    # 原任务(拿旧 token)哪怕这时候才跑完想去 complete/release,也不该生效。
    store.complete_market_version(project.id, _L1, 1, original_token)
    assert store.get_last_known_market_version(project.id, _L1) is None
    assert store.is_market_version_still_claimed(project.id, _L1, 1, reclaimed_token) is True  # 没被打扰


def test_listing_id_mismatch_resets_tracking(tmp_path: Path) -> None:
    """project 的服务被拆除重建后,新 listing 是全新身份、版本号从 1 重新
    计数——旧 listing 留下的 last_known_version(哪怕数值更大)不该继续
    挡住新 listing 的认领。"""
    store = AgentBoardStore(tmp_path / "sessions.db")
    project = _make_project(store)
    old_token = store.try_claim_market_version(project.id, _L1, 5, stale_after_seconds=300)
    store.complete_market_version(project.id, _L1, 5, old_token)
    assert store.get_last_known_market_version(project.id, _L1) == 5

    # 新 listing,版本号从 1 开始——数值上比旧 listing 的 5 小,但因为
    # listing_id 变了,应该被当成全新序列,能正常认领成功。
    new_token = store.try_claim_market_version(project.id, _L2, 1, stale_after_seconds=300)
    assert new_token is not None
    assert store.get_last_known_market_version(project.id, _L1) is None  # 旧 listing 的记录已经被替换
    assert store.get_last_known_market_version(project.id, _L2) is None  # 新 listing 还没 complete


def test_listing_id_mismatch_makes_stale_old_claim_harmless(tmp_path: Path) -> None:
    """旧 listing 认领了但没跑完(比如拆除服务发生在评价总结任务执行到
    一半的时候),新 listing 的认领应该完全不受它影响,旧任务哪怕之后才
    醒过来想 complete,也不该污染新 listing 的状态。"""
    store = AgentBoardStore(tmp_path / "sessions.db")
    project = _make_project(store)
    old_token = store.try_claim_market_version(project.id, _L1, 1, stale_after_seconds=300)

    new_token = store.try_claim_market_version(project.id, _L2, 1, stale_after_seconds=300)
    assert new_token is not None

    store.complete_market_version(project.id, _L1, 1, old_token)  # listing 已经不对了,应该被忽略
    assert store.get_last_known_market_version(project.id, _L2) is None
    assert store.is_market_version_still_claimed(project.id, _L2, 1, new_token) is True


def test_first_claim_integrity_error_falls_through_to_conditional_update(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """两个写入者同时判断出 row is None、都尝试插入——数据库主键约束会让
    其中一次提交失败,这不该变成一次未处理异常往上传(get_blade_os_deploy
    是状态轮询接口,不该因为这个偶发冲突直接 500)。这里没有真正插入一行
    竞争者,捕获异常、回滚、继续往下走"行已存在"的条件 UPDATE 分支后,
    UPDATE 自然找不到行可改(行确实不存在,我们自己的 insert 也被回滚
    了),最终是 None——真正验证"捕获后会 fall through 到 UPDATE、不是
    insert 失败就地放弃"这件事的是下面那条测试,那里真正有一行竞争者
    存在、能让 UPDATE 命中。"""
    store = AgentBoardStore(tmp_path / "sessions.db")
    project = _make_project(store)

    def _raise_integrity_error(self: Session, *args: object, **kwargs: object) -> None:
        raise IntegrityError("insert", {}, Exception("UNIQUE constraint failed"))

    monkeypatch.setattr(Session, "commit", _raise_integrity_error)

    assert store.try_claim_market_version(project.id, _L1, 1, stale_after_seconds=300) is None


def test_first_claim_conflict_lets_higher_version_win_via_update(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """两个实例并发首次认领同一个 project——version 2 的 insert 抢先提交
    成功,version 3 的 insert 撞了主键冲突。version 3 不该因为"insert 时机
    上慢了一步"就被永久跳过:回滚后转去走条件 UPDATE,版本号更大,应该能
    顶替掉刚插入的 version 2(Codex review 抓到的问题:之前 insert 冲突时
    直接 return None,谁先完成 insert 纯粹是偶然时序,跟版本号大小无关,
    如果版本号更大的那次恰好后到达,会被错误地永久跳过)。"""
    store = AgentBoardStore(tmp_path / "sessions.db")
    project = _make_project(store)

    original_commit = Session.commit
    call_count = {"n": 0}

    def _lose_race_to_a_concurrent_writer(self: Session, *args: object, **kwargs: object) -> None:
        call_count["n"] += 1
        if call_count["n"] == 1:
            # 模拟"另一个实例"在我们的 SELECT 之后、INSERT 之前抢先插入
            # 成功了 version=2 这一行——用独立 session 真正落地这一行,
            # 再让我们自己这次 commit 报冲突。
            with store._sessionmaker() as other:
                other.add(
                    AgentBoardProjectMarketVersion(
                        project_id=project.id,
                        listing_id=_L1,
                        last_known_version=None,
                        pending_version=2,
                        pending_token="winner-of-the-race",
                        pending_started_at=datetime.now(timezone.utc).isoformat(),
                        updated_at=datetime.now(timezone.utc).isoformat(),
                    )
                )
                original_commit(other)
            raise IntegrityError("insert", {}, Exception("UNIQUE constraint failed"))
        return original_commit(self, *args, **kwargs)

    monkeypatch.setattr(Session, "commit", _lose_race_to_a_concurrent_writer)

    token = store.try_claim_market_version(project.id, _L1, 3, stale_after_seconds=300)

    assert token is not None  # 版本 3 顶替掉了刚插入的版本 2
    assert store.is_market_version_still_claimed(project.id, _L1, 3, token)


def test_unrelated_projects_track_separately(tmp_path: Path) -> None:
    store = AgentBoardStore(tmp_path / "sessions.db")
    project_a = _make_project(store)
    project_b = _make_project(store, workspace_path="board-b")
    token = store.try_claim_market_version(project_a.id, _L1, 5, stale_after_seconds=300)
    store.complete_market_version(project_a.id, _L1, 5, token)
    assert store.get_last_known_market_version(project_b.id, _L1) is None
    assert store.try_claim_market_version(project_b.id, _L1, 1, stale_after_seconds=300) is not None
