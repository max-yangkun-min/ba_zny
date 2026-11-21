"""One-time reconciliation of executions started before board queue delivery."""

from pathlib import Path

import sqlalchemy as sa

from blade_agent.host.db_models import AgentBoardTask, AgentBoardTaskEvent, AgentBoardTaskRun
from blade_agent.host.worker_roles import prepare_once

_STORED_OPEN = ("queued", "starting", "running", "stopping")
_INTERRUPTED = "升级中断，可点击继续追问"


def reconcile_legacy_runs(engine, history_for, active_runner) -> int:
    runs = AgentBoardTaskRun.__table__
    cards = AgentBoardTask.__table__
    events = AgentBoardTaskEvent.__table__
    with engine.connect() as conn:
        legacy = conn.execute(sa.select(runs).where(runs.c.state.in_(_STORED_OPEN))).mappings().all()
        has_terminals = sa.inspect(conn).has_table("session_run_terminals")
        has_waiters = sa.inspect(conn).has_table("session_run_waiters")
    for run in legacy:
        sid, rid = run["session_id"], run["runner_run_id"]
        entries = history_for(sid) if sid and rid else []
        controls = [
            entry for entry in entries
            if entry.get("run_id") == rid and entry.get("kind") in {"run_start", "run_end"}
            and not entry.get("compaction_run")
        ]
        end = next(
            (entry for entry in reversed(controls)
             if entry["kind"] == "run_end" and entry.get("status") in {"completed", "failed", "interrupted"}),
            None,
        )
        with engine.connect() as conn:
            persisted = conn.execute(sa.text(
                "SELECT status,finish_reason FROM session_run_terminals "
                "WHERE session_id=:sid AND run_id=:rid AND status<>'waiting_for_input'"
            ), {"sid": sid, "rid": rid}).mappings().first() if sid and rid and has_terminals else None
        live = (
            not end and not persisted and run["state"] in {"running", "stopping"}
            and controls and controls[-1]["kind"] == "run_start" and active_runner(sid)
        )
        if end or persisted:
            terminal = end or persisted
            outcome = terminal["status"]
            reason = " / ".join(filter(None, (outcome, terminal.get("finish_reason"))))
            summary = str(terminal.get("output") or "").strip()[:200]
        else:
            outcome, reason, summary = "interrupted", _INTERRUPTED, ""
        with engine.begin() as conn:
            result = conn.execute(sa.update(runs).where(
                runs.c.id == run["id"], runs.c.state.in_(_STORED_OPEN),
            ).values(state="" if live else outcome, error="" if live else reason))
            if result.rowcount != 1:
                continue
            if not live:
                changed = conn.execute(sa.update(cards).where(
                    cards.c.id == run["task_id"], cards.c.active_run_id == run["id"],
                    cards.c.status != "archive",
                ).values(status="ended"))
                if changed.rowcount:
                    conn.execute(sa.insert(events).values(
                        project_id=run["project_id"], task_id=run["task_id"], run_id=run["id"],
                        session_id=sid or "board", source_id=f"board-upgrade:{run['id']}",
                        kind="run_succeeded" if outcome == "completed" else
                             "run_failed" if outcome == "failed" else "interrupted",
                        description=summary or reason, actor="platform", err_msg="",
                        payload_json="{}", created_at=run["updated_at"],
                    ))
            if has_waiters:
                conn.execute(sa.text(
                    "UPDATE session_run_waiters SET state='settled' WHERE owner=:owner AND state='waiting'"
                ), {"owner": f"board:{run['id']}"})
    return len(legacy)


def reconcile_board_once(workspace: Path, manager, database, redis) -> None:
    def prepare() -> None:
        def history_for(sid):
            return manager.prepare_history_store(sid).raw_entries()

        def active(sid):
            if redis is None:
                return False
            lease = redis.get(f"sess:{{{sid}}}:lease")
            return bool(lease and redis.exists(f"runner:{{{lease.split('|', 1)[0]}}}"))

        reconcile_legacy_runs(database, history_for, active)

    prepare_once(workspace_root=workspace, key="agent-board-queue-upgrade", prepare=prepare)
