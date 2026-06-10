# 技术设计

## 范围

本阶段只做 PR 1：稳定快速门禁。

包含：
- pytest 收集范围固定。
- 默认跳过 Docker、真实端口 e2e、在线 compaction。
- 给 `test_server_e2e.py` 补 e2e 标记。
- CI 新增 pytest 快速层。

不包含：
- pytest-xdist 并行。
- 大规模替换固定 sleep。
- Docker/e2e 进程内改造。
- fake/helper 收编。

## 关键决策

- D-01: 使用 `testpaths` 固定收集目录，而不是依赖开发者清理本机目录。
- D-02: 使用根目录 `conftest.py` 注册 `--run-docker` / `--run-e2e`，确保策略覆盖 `tests`、`host/tests`、`server/tests`、`agent-kit-python/tests`。
- D-03: 不把 `-m "not ..."` 写入全局 `addopts`，避免开发者运行单个重型测试时被静默 deselect。
- D-04: `pytest-timeout` 已在依赖中，先用 CI 命令显式 `--timeout=30`；是否进入全局 `addopts` 留到验证稳定后。
- D-05: CI 拆出 `test-python` job，与 lint/type/encryption 互不混淆，最终 `ci` gate 依赖它。

## 文件清单

- `pyproject.toml`
  - 增加 `testpaths`。
  - 扩展 `norecursedirs`。
- `conftest.py`
  - 新增全仓库 pytest option 和 collection hook。
- `tests/test_server_e2e.py`
  - 增加模块级 `pytestmark = pytest.mark.e2e`。
- `tests/test_casdoor_e2e.py`
  - 撤掉 `e2e` 标记，因为它使用 fake OIDC + TestClient，不属于真实端口 e2e。
- `.github/workflows/ci.yml`
  - Python path filter 增加 `agent-kit-python/**`。
  - 新增 `test-python` job。
  - `ci` gate 依赖并检查 `test-python`。

## CI 命令

```bash
uv run --no-sync pytest -q --timeout=30 --durations=20
```

默认跳过由根目录 `conftest.py` 完成，不在命令里写 marker 排除。

## 验证策略

本地验证：

```bash
uv run pytest --collect-only -q
uv run pytest --collect-only -q tests/test_server_e2e.py
uv run pytest --collect-only -q tests/test_sandbox_docker_integration.py
uv run pytest -q tests/test_casdoor_e2e.py
uv run pytest -q tests/test_server_e2e.py::test_server_rest_socket_projection_e2e
uv run pytest -q tests/test_sandbox_docker_integration.py::test_real_runtime_file_tools_share_container_filesystem_and_root_home
```

其中后两条应默认显示 skipped；加 `--run-e2e` 或 `--run-docker` 后才进入真实执行路径。

## 风险

- `tests/test_casdoor_e2e.py` 文件名仍包含 e2e，但本阶段只撤 marker，不改文件名，避免无关重命名扩大 diff。
- 根目录 `conftest.py` 会影响所有 testpaths 下测试，必须保持逻辑窄小，只处理 marker 跳过，不引入业务 fixture。
- CI 首次加入 pytest 可能暴露现有快速层失败；应以修复测试或收窄错误 marker 为优先，不回退门禁。
