# 需求文档

## 简介

当前 Python 测试没有进入 PR 门禁，默认本地运行也会混入 Docker、真实端口 e2e、在线 compaction 等重型测试，导致反馈慢且测试债容易累积。本阶段只建立稳定快速门禁，不引入 xdist，不做大规模 sleep 清理。

## 关键决策

- D-01: 默认 Python 测试必须只覆盖离线、无真实 Docker、无真实端口、无在线 LLM 依赖的快速层。
- D-02: Docker、真实端口 e2e、在线 compaction 测试默认跳过，但必须能通过显式参数运行，跳过原因必须可见。
- D-03: pytest 收集范围必须固定到本仓库测试目录，避免扫描本机残留 worktree、前端、CLI 或其它非测试目录。
- D-04: PR CI 必须开始运行 Python pytest 快速层，防止测试失败继续在主干累积。
- D-05: 本阶段不引入 pytest-xdist，不大规模重写测试 helper 或固定 sleep；这些作为后续阶段处理。

## 需求

### 需求 1 - 快速测试收集

**用户故事：** 作为开发者，我想让默认 pytest 只收集本仓库明确的测试目录，以便本机环境残留不会拖慢或污染测试。

#### 验收标准

1. 当在仓库根目录运行 `uv run pytest --collect-only -q` 时，pytest 应该只收集 `tests`、`host/tests`、`server/tests`、`agent-kit-python/tests`。
2. 当仓库根目录存在 `.claude/worktrees`、`web`、`cli` 等目录时，pytest 不应该递归扫描这些目录。

### 需求 2 - 默认跳过重型测试

**用户故事：** 作为开发者，我想默认运行快速、稳定的测试，以便日常修改能在可接受时间内得到反馈。

#### 验收标准

1. 当运行 `uv run pytest` 时，如果测试标记为 `docker`、`requires_docker`、`e2e` 或 `compaction_online`，那么 pytest 应该跳过该测试并显示原因。
2. 当运行 `uv run pytest --run-docker` 时，Docker 类测试不应该因默认策略被跳过。
3. 当运行 `uv run pytest --run-e2e` 时，`e2e` 和 `compaction_online` 测试不应该因默认策略被跳过。

### 需求 3 - CI pytest 门禁

**用户故事：** 作为维护者，我想让 PR CI 运行 Python 快速测试，以便主干不会再次积累大量失败测试。

#### 验收标准

1. 当 PR 修改 Python 相关路径时，CI 应该运行 pytest 快速层。
2. 当 pytest 快速层失败时，最终 `ci` gate 应该失败。
3. 当 PR 只修改 Web 路径时，Python pytest job 不应该无意义运行。
