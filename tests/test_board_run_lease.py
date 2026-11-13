from __future__ import annotations

import sqlalchemy as sa

from blade_agent.server.routes._board_run_lease import (
    executor_still_running,
    recorded_terminal,
    session_lease_holder,
)


class FakeRedis:
    """Just the two key shapes the lease check reads."""

    def __init__(self, lease: str | None = None, heartbeat: bool = True) -> None:
        self.lease = lease
        self.heartbeat = heartbeat
        self.fail = False
        self.reads: list[str] = []
        # Values returned by successive `get` calls, when the lease changes
        # between two reads inside one check.
        self.get_sequence: list[str | None] = []

    async def get(self, key: str):
        if self.fail:
            raise RuntimeError("redis down")
        self.reads.append(key)
        if self.get_sequence:
            return self.get_sequence.pop(0)
        return self.lease

    async def exists(self, key: str):
        if self.fail:
            raise RuntimeError("redis down")
        self.reads.append(key)
        return 1 if self.heartbeat else 0


def _database(tmp_path):
    engine = sa.create_engine(f"sqlite:///{tmp_path / 'runs.db'}")
    with engine.begin() as conn:
        conn.execute(sa.text(
            "CREATE TABLE session_run_terminals(session_id TEXT, run_id TEXT, status TEXT,"
            " finish_reason TEXT DEFAULT '', log_seq BIGINT DEFAULT 0, terminated_at TEXT DEFAULT '')"
        ))
    return engine


def _record(engine, session_id: str, run_id: str, status: str) -> None:
    with engine.begin() as conn:
        conn.execute(
            sa.text("INSERT INTO session_run_terminals(session_id,run_id,status) VALUES(:s,:r,:t)"),
            {"s": session_id, "r": run_id, "t": status},
        )


# A live lease plus no recorded end is the only combination that means "still
# running". It is what stops an observation error from settling a run that is
# still writing.
def test_live_lease_without_recorded_end_is_running(tmp_path):
    import asyncio

    engine = _database(tmp_path)
    redis = FakeRedis(lease="runner-a|u1", heartbeat=True)
    assert asyncio.run(executor_still_running(
        redis=redis, database=engine, session_id="s1", run_id="r1",
    )) is True


# The executor released the lease: nothing is writing any more, so settlement may
# proceed even though no end was recorded — that is a crashed runner, not a
# running one.
def test_absent_lease_is_not_running(tmp_path):
    import asyncio

    engine = _database(tmp_path)
    assert asyncio.run(executor_still_running(
        redis=FakeRedis(lease=None), database=engine, session_id="s1", run_id="r1",
    )) is False


# A lease whose owner stopped renewing is a dead process waiting out its TTL.
# Treating it as absent lets settlement happen now instead of after 30 seconds.
def test_lease_without_heartbeat_is_not_running(tmp_path):
    import asyncio

    engine = _database(tmp_path)
    assert asyncio.run(executor_still_running(
        redis=FakeRedis(lease="runner-a|u1", heartbeat=False),
        database=engine, session_id="s1", run_id="r1",
    )) is False


# run_end is appended *before* the runner is done: automatic compaction runs and
# the lease is released only afterwards. A recorded terminal therefore must not
# override a live lease, or the workspace teardown would delete the work the
# runner is still compacting into.
def test_live_lease_outranks_a_recorded_end(tmp_path):
    import asyncio

    engine = _database(tmp_path)
    _record(engine, "s1", "r1", "completed")
    assert asyncio.run(executor_still_running(
        redis=FakeRedis(lease="runner-b|u1", heartbeat=True),
        database=engine, session_id="s1", run_id="r1",
    )) is True


# With a runner queue, a released lease means the executor is done whatever the
# terminal table says.
def test_released_lease_settles(tmp_path):
    import asyncio

    engine = _database(tmp_path)
    _record(engine, "s1", "r1", "completed")
    assert asyncio.run(executor_still_running(
        redis=FakeRedis(lease=None), database=engine, session_id="s1", run_id="r1",
    )) is False


# A configured Redis that cannot be read is not evidence the executor stopped:
# settling under a runner that is still writing is the harm this check exists to
# prevent, so the answer is "possibly running" and the caller keeps waiting.
def test_unreadable_lease_store_is_treated_as_running(tmp_path):
    import asyncio

    engine = _database(tmp_path)
    redis = FakeRedis(lease="runner-a|u1")
    redis.fail = True
    assert asyncio.run(executor_still_running(
        redis=redis, database=engine, session_id="s1", run_id="r1",
    )) is True


# A command against a black-holed Redis must not hang the caller: the dispatcher
# checks settlements serially, so one hung read would stall every run behind it.
def test_hung_redis_read_times_out_and_keeps_waiting(tmp_path, monkeypatch):
    import asyncio

    from blade_agent.server.routes import _board_run_lease

    engine = _database(tmp_path)

    class Hanging(FakeRedis):
        async def get(self, key):
            await asyncio.sleep(3600)

        async def exists(self, key):
            await asyncio.sleep(3600)

    monkeypatch.setattr(_board_run_lease, "_REDIS_READ_TIMEOUT", 0.01)
    assert asyncio.run(executor_still_running(
        redis=Hanging(lease="runner-a|u1"), database=engine,
        session_id="s1", run_id="r1",
    )) is True


# A dead owner's lease can be pruned and re-acquired between the heartbeat check
# and this one. The new owner may be alive, so a missing heartbeat only proves the
# session is free if nobody took it over in between.
def test_lease_taken_over_mid_check_is_treated_as_running(tmp_path):
    import asyncio

    engine = _database(tmp_path)
    redis = FakeRedis(lease="runner-a|u1", heartbeat=False)
    # First read: A (the dead owner). Second read: B has taken the session over.
    redis.get_sequence = ["runner-a|u1", "runner-b|u1"]
    assert asyncio.run(executor_still_running(
        redis=redis, database=engine, session_id="s1", run_id="r1",
    )) is True


# Without the runner queue there are no leases; the recorded terminal decides.
def test_missing_redis_falls_back_to_recorded_terminal(tmp_path):
    import asyncio

    engine = _database(tmp_path)
    # A deployment with no runner queue keeps the behaviour it always had: the
    # executor there reports its own result, so settlement is not gated.
    assert asyncio.run(executor_still_running(
        redis=None, database=engine, session_id="s1", run_id="r1",
    )) is False


# An unreadable lease store is unknown, not "released": the recorded end is
# written before the executor stops, so it cannot stand in for the lease.
def test_unreadable_redis_still_waits_despite_a_recorded_end(tmp_path):
    import asyncio

    engine = _database(tmp_path)
    _record(engine, "s1", "r1", "completed")
    redis = FakeRedis(lease="runner-a|u1")
    redis.fail = True
    assert asyncio.run(executor_still_running(
        redis=redis, database=engine, session_id="s1", run_id="r1",
    )) is True


# A database without the table (older deployment) reports "no recorded end"
# rather than raising: the caller then consults the lease, which is the only
# other signal available.
def test_missing_terminal_table_is_not_an_error(tmp_path):
    engine = sa.create_engine(f"sqlite:///{tmp_path / 'empty.db'}")
    assert recorded_terminal(engine, "s1", "r1") is None


def test_terminal_status_is_returned(tmp_path):
    engine = _database(tmp_path)
    _record(engine, "s1", "r1", "failed")
    assert recorded_terminal(engine, "s1", "r1") == "failed"
    assert recorded_terminal(engine, "s1", "other") is None


def test_lease_reads_the_runners_key_format():
    import asyncio

    redis = FakeRedis(lease="runner-a|u1")
    holder = session_lease_holder(redis)
    assert asyncio.run(holder("s1")) == "runner-a"
    # The brace-delimited hash tag is the runner's own key format; a different
    # shape would silently never match and every run would look unowned.
    assert redis.reads == ["sess:{s1}:lease", "runner:{runner-a}"]


def test_lease_without_heartbeat_key_is_none(tmp_path):
    import asyncio

    holder = session_lease_holder(FakeRedis(lease="runner-a|u1", heartbeat=False))
    assert asyncio.run(holder("s1")) is None
