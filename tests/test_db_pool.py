from unittest.mock import Mock

import pytest

from blade_agent.host import db


@pytest.mark.parametrize(
    ("workers", "size", "overflow"),
    [(None, 6, 4), ("1", 6, 4), ("2", 6, 4), ("4", 3, 2), ("8", 1, 1), ("16", 1, 0)],
)
def test_postgres_pool_budget(monkeypatch, workers, size, overflow):
    if workers is None:
        monkeypatch.delenv("BLADE_AGENT_PYTHON_WORKERS", raising=False)
    else:
        monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", workers)
    create_engine = Mock(wraps=db.create_engine)
    monkeypatch.setattr(db, "create_engine", create_engine)
    url = "postgresql+psycopg://localhost/ba"

    engine = db._make_engine(url)
    try:
        create_engine.assert_called_once_with(
            url, future=True, connect_args={}, pool_size=size, max_overflow=overflow,
            pool_timeout=5, pool_pre_ping=True,
        )
    finally:
        engine.dispose()


def test_sqlite_engine_keeps_its_pool_defaults_and_pragmas(tmp_path, monkeypatch):
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "16")
    create_engine = Mock(wraps=db.create_engine)
    monkeypatch.setattr(db, "create_engine", create_engine)
    url = f"sqlite:///{tmp_path / 'test.db'}"

    engine = db._make_engine(url)
    try:
        create_engine.assert_called_once_with(
            url, future=True, connect_args={"check_same_thread": False},
        )
        with engine.connect() as connection:
            assert connection.exec_driver_sql("PRAGMA busy_timeout").scalar_one() == 5000
            assert connection.exec_driver_sql("PRAGMA foreign_keys").scalar_one() == 1
    finally:
        engine.dispose()
