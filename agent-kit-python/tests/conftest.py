from __future__ import annotations

import pytest


def pytest_addoption(parser: pytest.Parser) -> None:
    try:
        parser.addoption(
            "--run-e2e",
            action="store_true",
            default=False,
            help="运行真实端口或真实服务的 agent-kit e2e 测试",
        )
    except ValueError:
        pass


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    markexpr = str(getattr(config.option, "markexpr", "") or "")
    if "e2e" in markexpr or config.getoption("run_e2e", default=False):
        return

    skip_e2e = pytest.mark.skip(reason="需要 --run-e2e 或 -m e2e 才会运行")
    for item in items:
        if "e2e" in item.keywords:
            item.add_marker(skip_e2e)
