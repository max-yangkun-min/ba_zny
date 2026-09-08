"""Exercise production Python/Go user stores in separate local processes.

uv run python scripts/check_auth_user_transactions.py [--postgres-url URL]
The optional URL must name a disposable localhost database: this probe creates
and drops its own schema. Credentials travel to workers over stdin, not argv.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import selectors
import subprocess
import sys
import tempfile
from typing import Any

import sqlalchemy as sa
from sqlalchemy.orm import sessionmaker

from blade_agent.server.auth import UserDB
from blade_agent.server.db_models import AuthUser, OAuthAccount, UserApiKey
from blade_agent.server.oauth.models import OAuthUserInfo

ROOT = Path(__file__).resolve().parents[1]


def worker() -> None:
    config = json.loads(sys.stdin.readline())
    engine = sa.create_engine(config["url"])
    store = UserDB.__new__(UserDB)
    store._sessionmaker = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    print("ready", flush=True)
    for line in sys.stdin:
        data = json.loads(line)
        kw = {"display_name": data.get("DisplayName")} if data.get("SyncDisplayName") else {}
        try:
            user = store.find_or_create_oauth_user_with_result(
                data["Provider"],
                OAuthUserInfo(provider_user_id=data["Subject"], username=data["Username"],
                              avatar_url=data.get("AvatarURL"), union_id=data.get("UnionID")),
                **kw,
            ).user
            print(json.dumps({"user": {"ID": user.id, "Username": user.username,
                                       "AvatarURL": user.avatar_url, "DisplayName": user.display_name}}), flush=True)
        except Exception as exc:
            # Never print a database URL, query parameters, or credentials.
            print(json.dumps({"error": type(exc).__name__}), flush=True)
    engine.dispose()


def read_all(processes: list[subprocess.Popen], *, json_output: bool) -> list[Any]:
    with selectors.DefaultSelector() as selector:
        for index, proc in enumerate(processes):
            selector.register(proc.stdout, selectors.EVENT_READ, index)
        results = [None] * len(processes)
        while selector.get_map():
            events = selector.select(10)
            if not events:
                raise AssertionError("worker response deadline exceeded")
            for key, _ in events:
                line = key.fileobj.readline()
                if not line:
                    raise AssertionError("worker exited without a result")
                results[key.data] = json.loads(line) if json_output else line.strip()
                selector.unregister(key.fileobj)
        return results


def run(go_worker: Path, url: str, schema: str | None) -> dict[str, Any]:
    engine = sa.create_engine(url)
    if schema:
        with engine.begin() as conn:
            conn.exec_driver_sql(f'CREATE SCHEMA "{schema}"')
        url_object = sa.engine.make_url(url)
        options = f"-csearch_path={schema}"
        worker_url = url_object.update_query_dict({"options": options}).render_as_string(hide_password=False)
        engine.dispose()
        engine = sa.create_engine(worker_url)
        go_dsn = worker_url.replace("postgresql+psycopg://", "postgresql://")
        driver = "pgx"
    else:
        worker_url = url
        go_dsn = sa.engine.make_url(url).database + "?_pragma=journal_mode(WAL)&_pragma=busy_timeout(0)"
        driver = "sqlite"
    processes: list[subprocess.Popen] = []
    tables = [AuthUser.__table__, OAuthAccount.__table__, UserApiKey.__table__]
    try:
        for table in tables:
            table.create(engine)
        if not schema:
            with engine.connect() as conn:
                conn.exec_driver_sql("PRAGMA journal_mode=WAL")
        for language in ["go"] * 4 + ["python"] * 4:
            command = [str(go_worker)] if language == "go" else [sys.executable, __file__, "--worker"]
            proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            processes.append(proc)
            config = {"Driver": driver, "DSN": go_dsn} if language == "go" else {"url": worker_url}
            proc.stdin.write(json.dumps(config) + "\n")
            proc.stdin.flush()
        assert read_all(processes, json_output=False) == ["ready"] * len(processes)
        results = {}
        for scenario in ["first", "occupied_id", "same_name", "old_binding", "dangling", "profiles"]:
            with engine.begin() as conn:
                conn.execute(sa.delete(OAuthAccount))
                conn.execute(sa.delete(AuthUser))
                if scenario in {"occupied_id", "old_binding"}:
                    conn.execute(sa.insert(AuthUser).values(id="subject", username="occupied", created_at="2026-01-01"))
                if scenario == "old_binding":
                    conn.execute(sa.insert(AuthUser).values(id="bound", username="alice_1234", created_at="2026-01-01"))
                if scenario in {"old_binding", "dangling"}:
                    conn.execute(sa.insert(OAuthAccount).values(user_id="bound", provider="casdoor", provider_user_id="subject", created_at="2026-01-01"))
            for index, proc in enumerate(processes):
                identity = {"Provider": "casdoor", "Subject": f"subject-{index}" if scenario == "same_name" else "subject",
                            "Username": "\x1c alice \x1f" if scenario == "profiles" else "alice", "AvatarURL": "avatar", "DisplayName": "\x1d Alice \x1e", "SyncDisplayName": True}
                proc.stdin.write(json.dumps(identity) + "\n")
                proc.stdin.flush()
            answers = read_all(processes, json_output=True)
            assert all("error" not in item for item in answers), (scenario, answers)
            ids = {item["user"]["ID"] for item in answers}
            with engine.connect() as conn:
                bindings = conn.execute(sa.select(OAuthAccount.user_id)).scalars().all()
                users = conn.execute(sa.select(AuthUser.id)).scalars().all()
            assert len(ids) == (8 if scenario == "same_name" else 1), (scenario, ids)
            assert len(bindings) == len(ids) and set(bindings) == ids
            assert len(users) == len(ids) + (1 if scenario in {"occupied_id", "old_binding"} else 0)
            if scenario in {"old_binding", "dangling"}:
                assert ids == {"bound"}
            if scenario == "occupied_id":
                assert "subject" not in ids
            assert all(item["user"]["DisplayName"] == "Alice" for item in answers)
            if scenario == "old_binding":
                assert {item["user"]["Username"] for item in answers} == {"alice_1234"}
            if scenario == "profiles":
                for proc in processes:
                    proc.stdin.write(json.dumps({"Provider": "casdoor", "Subject": "subject", "Username": "alice", "SyncDisplayName": True}) + "\n")
                    proc.stdin.flush()
                cleared = read_all(processes, json_output=True)
                assert all(item["user"]["AvatarURL"] == "avatar" and item["user"]["DisplayName"] is None for item in cleared)
            results[scenario] = {"calls": len(answers) + (8 if scenario == "profiles" else 0), "unique_users": len(ids)}
        for concurrent_restore in [False, True]:
            with engine.begin() as conn:
                conn.execute(sa.delete(OAuthAccount))
                conn.execute(sa.delete(AuthUser))
                conn.execute(sa.insert(OAuthAccount).values(user_id="reserved-ba-id", provider="casdoor", provider_user_id="original-sub", created_at="2026-01-01"))
            for index, proc in enumerate(processes):
                original = concurrent_restore and index % 2 == 0
                proc.stdin.write(json.dumps({"Provider": "casdoor", "Subject": "original-sub" if original else "reserved-ba-id", "Username": "original" if original else "new-user"}) + "\n")
                proc.stdin.flush()
            answers = read_all(processes, json_output=True)
            assert all("error" not in item for item in answers), ("reserved-id", answers)
            new_ids = {item["user"]["ID"] for index, item in enumerate(answers) if not concurrent_restore or index % 2}
            assert len(new_ids) == 1 and "reserved-ba-id" not in new_ids
            if concurrent_restore:
                assert {item["user"]["ID"] for index, item in enumerate(answers) if index % 2 == 0} == {"reserved-ba-id"}
            else:
                # Restore the original only after both languages have resolved
                # the new identity: users was absent during its ID allocation.
                for proc in processes:
                    proc.stdin.write(json.dumps({"Provider": "casdoor", "Subject": "original-sub", "Username": "original"}) + "\n")
                    proc.stdin.flush()
                restored = read_all(processes, json_output=True)
                assert all("error" not in item and item["user"]["ID"] == "reserved-ba-id" for item in restored)
            with engine.connect() as conn:
                bindings = dict(conn.execute(sa.select(OAuthAccount.provider_user_id, OAuthAccount.user_id)).all())
                assert bindings["original-sub"] == "reserved-ba-id"
                assert bindings["reserved-ba-id"] in new_ids
                assert conn.scalar(sa.select(sa.func.count()).select_from(AuthUser)) == 2
            results["reserved_id_race" if concurrent_restore else "reserved_id"] = {"calls": 8 if concurrent_restore else 16, "passed": True}
        # Restore a known profile before the unchanged-read probe.
        for proc in processes:
            proc.stdin.write(json.dumps({"Provider": "casdoor", "Subject": "subject", "Username": "alice", "SyncDisplayName": True}) + "\n")
            proc.stdin.flush()
        assert all("error" not in item for item in read_all(processes, json_output=True))
        # A writer lock must not obstruct identical profile reads.
        with engine.connect() as lock:
            if schema:
                lock.exec_driver_sql("LOCK TABLE users, oauth_accounts IN SHARE MODE")
            else:
                lock.exec_driver_sql("BEGIN IMMEDIATE")
            for proc in processes:
                proc.stdin.write(json.dumps({"Provider": "casdoor", "Subject": "subject", "Username": "alice", "SyncDisplayName": True}) + "\n")
                proc.stdin.flush()
            answers = read_all(processes, json_output=True)
            assert all("error" not in item for item in answers), ("read_only", answers)
            lock.rollback()
        results["read_only"] = {"calls": 16, "locked_read_calls": 8, "passed": True}
        # A failure after users INSERT must roll back both languages entirely.
        with engine.begin() as conn:
            conn.execute(sa.delete(OAuthAccount))
            conn.execute(sa.delete(AuthUser))
            if schema:
                conn.exec_driver_sql("CREATE FUNCTION reject_binding() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected binding failure'; END $$")
                conn.exec_driver_sql("CREATE TRIGGER reject_binding BEFORE INSERT ON oauth_accounts FOR EACH ROW EXECUTE FUNCTION reject_binding()")
            else:
                conn.exec_driver_sql("CREATE TRIGGER reject_binding BEFORE INSERT ON oauth_accounts BEGIN SELECT RAISE(ABORT, 'injected binding failure'); END")
        for proc in processes:
            proc.stdin.write(json.dumps({"Provider": "casdoor", "Subject": "rollback", "Username": "rollback"}) + "\n")
            proc.stdin.flush()
        answers = read_all(processes, json_output=True)
        assert all("error" in item for item in answers)
        with engine.begin() as conn:
            assert conn.scalar(sa.select(sa.func.count()).select_from(AuthUser)) == 0
            assert conn.scalar(sa.select(sa.func.count()).select_from(OAuthAccount)) == 0
            conn.exec_driver_sql("DROP TRIGGER reject_binding" + (" ON oauth_accounts" if schema else ""))
        for proc in processes:
            proc.stdin.write(json.dumps({"Provider": "casdoor", "Subject": "rollback", "Username": "rollback"}) + "\n")
            proc.stdin.flush()
        answers = read_all(processes, json_output=True)
        assert all("error" not in item for item in answers)
        assert {item["user"]["ID"] for item in answers} == {"rollback"}
        results["rollback_and_retry"] = {"calls": 16, "passed": True}
        return results
    finally:
        for proc in processes:
            if proc.stdin:
                proc.stdin.close()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        if schema:
            with engine.begin() as conn:
                conn.exec_driver_sql(f'DROP SCHEMA "{schema}" CASCADE')
        engine.dispose()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--postgres-url")
    parser.add_argument("--worker", action="store_true")
    args = parser.parse_args()
    if args.worker:
        worker()
        return
    if args.postgres_url:
        parsed = sa.engine.make_url(args.postgres_url)
        if parsed.host not in {"localhost", "127.0.0.1", "::1"}:
            parser.error("only a disposable localhost PostgreSQL instance is allowed")
    with tempfile.TemporaryDirectory(prefix="auth-user-transactions-") as temporary:
        binary = Path(temporary) / "worker"
        subprocess.run(["go", "build", "-o", str(binary), "./internal/host/users/testdata/worker.go"], cwd=ROOT / "ba", check=True)
        results = {"sqlite": run(binary, f"sqlite:///{temporary}/users.db", None)}
        if args.postgres_url:
            results["postgresql"] = run(binary, args.postgres_url, f"auth_probe_{os.urandom(5).hex()}")
        print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
