"""Measure root memory recall on a temporary SQLite or dedicated empty PG database."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Lock
from time import perf_counter

from sqlalchemy import event

from blade_agent.host import db
from blade_agent.host.memory import lexical
from blade_agent.host.memory.coordinator import MemoryInjectionCoordinator
from blade_agent.host.memory.store import MemoryStore
from blade_agent.host.sessions.prepare_history import PrepareHistoryStore

USERS = [f"bench-{i}" for i in range(8)]
ROLE = "benchmark/finance"
QUERY = "财务月报 对账 风险"
COUNTS = {"sql": 0, "body_tokens": 0}
LOCK = Lock()


def measure(workers, n, recall):
    def trial(index):
        start = perf_counter()
        recall(USERS[index % len(USERS)])
        return (perf_counter() - start) * 1000

    COUNTS.update(sql=0, body_tokens=0)
    start = perf_counter()
    with ThreadPoolExecutor(max_workers=workers) as pool:
        samples = sorted(pool.map(trial, range(n)))
    elapsed = perf_counter() - start
    return {"workers": workers, "qps": n / elapsed,
            **{f"p{p}_ms": samples[min(len(samples)-1, len(samples)*p//100)] for p in (50, 95, 99)},
            **{name + "_per_request": value / n for name, value in COUNTS.items()}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--journal", type=Path)
    parser.add_argument("--requests", type=int, default=160)
    parser.add_argument("--keep-sqlite", type=Path, help="write a dedicated fixture for the Go benchmark")
    args = parser.parse_args()
    with TemporaryDirectory(prefix="issue4885-") as directory:
        path = args.keep_sqlite or Path(directory) / "memory.db"
        if path.exists():
            raise FileExistsError(path)
        db.prepare_business_database(path)
        engine = db.get_engine(path)
        store = MemoryStore(path)
        for user in USERS + ["shared-author"]:
            for index in range(48):
                topic = "财务月报 对账 风险" if index % 4 == 0 else "报表审批 采购"
                shared = user == "shared-author"
                memory_id = store.add("feedback", f"{topic} 采购流程 检查归档 项目编号 {index}",
                                      "benchmark", user_id=user, scope="biz_role" if shared else "user",
                                      owner=ROLE if shared else user, topic=topic)
                if shared:
                    for audience in USERS:
                        store.set_user_override(memory_id, audience, False)
        original = lexical._tokenize_document_text

        def count_tokenize(value):
            with LOCK:
                COUNTS["body_tokens"] += 1
            return original(value)

        lexical._tokenize_document_text = count_tokenize

        @event.listens_for(engine, "before_cursor_execute")
        def count_sql(conn, cursor, statement, parameters, context, executemany):
            with LOCK:
                COUNTS["sql"] += 1

        coordinator = MemoryInjectionCoordinator(store, lexical.LexicalMemoryService(store=store))
        def recall(user):
            result = coordinator.inject_for_chat(user_id=user, query=QUERY, biz_role_owner=ROLE,
                                                 update_hit_count=False)
            if len(result["injected"]) != 12:
                raise RuntimeError(f"Unexpected recall count: {len(result['injected'])}")

        recall(USERS[0])
        for workers in (1, 8):
            print(json.dumps({"database": engine.dialect.name, **measure(workers, args.requests, recall)}))
        if args.journal:
            samples = []
            for _ in range(8):
                start = perf_counter()
                history = PrepareHistoryStore(args.journal.parent, history_dir=args.journal.parent)
                history.validate()
                samples.append((perf_counter() - start) * 1000)
            print(json.dumps({"python_cold_history_ms": samples}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
