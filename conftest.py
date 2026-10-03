from __future__ import annotations

import re

import pytest

_DOCKER_MARKERS = frozenset({"docker", "requires_docker"})
_E2E_MARKERS = frozenset({"e2e", "compaction_online"})
_PROCESS_MARKERS = frozenset({"process"})


@pytest.fixture(autouse=True)
def isolate_local_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep developer .env values from leaking into isolated unit tests."""
    monkeypatch.delenv("BLADE_AGENT_DATABASE_URL", raising=False)
    monkeypatch.delenv("BLADE_DEV_LICENSE_UNLOCK", raising=False)
    monkeypatch.delenv("CHECK_LICENSE", raising=False)
    # 影响预览地址/外部访问地址的形态,默认按「没配域名」跑,需要域名的用例自己 setenv。
    monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
    monkeypatch.delenv("BLADE_PUBLISHED_APP_DOMAIN", raising=False)

    from blade_agent.host import db as host_db

    host_db.dispose_all()
    yield
    host_db.dispose_all()


def pytest_addoption(parser: pytest.Parser) -> None:
    parser.addoption(
        "--block-external-network", action="store_true", default=False,
        help="拒绝 Python 外部 DNS/网络发送，只允许本地测试服务；不覆盖子进程",
    )
    parser.addoption(
        "--run-docker",
        action="store_true",
        default=False,
        help="运行需要 Docker daemon 或沙盒镜像的测试",
    )
    parser.addoption(
        "--run-e2e",
        action="store_true",
        default=False,
        help="运行真实端口、真实网络或在线 LLM 的端到端测试",
    )
    parser.addoption(
        "--run-process",
        action="store_true",
        default=False,
        help="运行依赖宿主 subprocess、信号或后台进程语义的测试",
    )


def pytest_configure(config: pytest.Config) -> None:
    if config.getoption("block_external_network", default=False):
        from tests._helpers.network_guard import install, install_metadata_transport_guards, install_http_transport_guards
        install()
        install_metadata_transport_guards()
        install_http_transport_guards()
        config.pluginmanager.register(_OfflineFailureReports(config), "offline_failure_reports")


class _OfflineFailureReports:
    """Keep a usable failure trace even if a large offline run is interrupted."""
    def __init__(self, config: pytest.Config):
        self.config = config

    def pytest_runtest_logreport(self, report):
        reporter = self.config.pluginmanager.get_plugin("terminalreporter")
        if report.failed and reporter is not None:
            reporter.write_line(f"\nOFFLINE FAILURE: {report.nodeid} ({report.when})")
            reporter.write_line(report.longreprtext)


@pytest.fixture(autouse=True)
def reject_external_test_network(request: pytest.FixtureRequest):
    if not request.config.getoption("block_external_network", default=False):
        yield
        return
    from tests._helpers.network_guard import take_violations
    take_violations()
    yield
    violations = take_violations()
    assert not violations, "\n".join(violations)


def _marker_expr_opts_in(markexpr: str, marker_names: frozenset[str]) -> bool:
    """Treat positive marker occurrences as explicit opt-in commands."""
    if not markexpr:
        return False
    tokens = re.findall(r"\(|\)|\b[\w_:-]+\b", markexpr)

    def scan(index: int, negated: bool = False) -> tuple[bool, int]:
        pending_not = False
        while index < len(tokens):
            token = tokens[index]
            if token == ")":
                return False, index + 1
            if token == "not":
                pending_not = not pending_not
                index += 1
                continue
            if token == "(":
                found, index = scan(index + 1, negated ^ pending_not)
                if found:
                    return True, index
                pending_not = False
                continue
            if token in marker_names and not (negated ^ pending_not):
                return True, index + 1
            pending_not = False
            index += 1
        return False, index

    found, _ = scan(0)
    return found


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    markexpr = str(getattr(config.option, "markexpr", "") or "")
    run_docker = bool(config.getoption("run_docker", default=False)) or _marker_expr_opts_in(
        markexpr, _DOCKER_MARKERS
    )
    run_e2e = bool(config.getoption("run_e2e", default=False)) or _marker_expr_opts_in(
        markexpr, _E2E_MARKERS
    )
    run_process = bool(config.getoption("run_process", default=False)) or _marker_expr_opts_in(
        markexpr, _PROCESS_MARKERS
    )
    skip_docker = pytest.mark.skip(reason="需要 --run-docker 才会运行 Docker / sandbox 测试")
    skip_e2e = pytest.mark.skip(reason="需要 --run-e2e 才会运行 e2e / online 测试")
    skip_process = pytest.mark.skip(reason="需要 --run-process 才会运行宿主进程语义测试")

    for item in items:
        if not run_docker and (
            "docker" in item.keywords or "requires_docker" in item.keywords
        ):
            item.add_marker(skip_docker)
        if not run_e2e and (
            "e2e" in item.keywords or "compaction_online" in item.keywords
        ):
            item.add_marker(skip_e2e)
        if not run_process and "process" in item.keywords:
            item.add_marker(skip_process)
