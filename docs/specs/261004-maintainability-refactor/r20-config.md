# R20 配置所有权与现有默认值

关联：BIG #3240；R20 #3260。这里只记录 BA、runner 和 Python 启动共同涉及的少量配置，不重写全仓环境变量。

## 已核对的来源与消费者

已阅读仓库 `AGENTS.md`、`coverage-scan` 和 S1 切换记录，并按真实调用链检查：

- Go 公网/内部服务入口：`ba/internal/server/server.go:Run` → `config.Load`；工作目录、数据库路径与 runner 历史服务使用同一 `Config`。
- 独立 runner 入口：`ba/cmd/runner/main.go:run`；`--workspace` 为空时直接复用 `config.Load`，不另写一套环境路径解析。
- Python 应用工厂：`server/src/blade_agent/server/app.py:create_app` → `_resolve_repo_relative_path`；显式 `workspace` 参数优先于环境路径。
- Python 模型/工具设置：`host/src/blade_agent/host/llm/config.py:EngineConfig` 及其既有 `load_dotenv`；不把部署地址、workspace 或退役开关塞进模型设置。
- Python runner 注入：`server/src/blade_agent/server/deps.py:init_deps`；无条件安装 `RunnerAdapter`，连接地址通过 `RunnerInternalClient` 构造。
- 开发与生产部署：`start_server.sh`、`docker/runtime/entrypoint.sh`；脚本负责启动拓扑和导出连接信息，本项不修改脚本或部署模板。

## 来源/default 小清单

| 项目 | 唯一 owner / 消费者 | unset / empty / explicit 的现有语义 |
| --- | --- | --- |
| Go `.env` | `ba/internal/config/config.go:Load`；gateway 和默认 workspace 的 runner | 只从找到的 repo root 读取 `.env`；已存在的进程值优先，包括空串 |
| Python `.env` | `host/llm/config.py` 既有启动加载；`EngineConfig` 和 server 工厂读取进程环境 | 向上查找 `.env`，在仓库边界停止；`load_dotenv` 不覆盖已存在的进程值，包括空串 |
| Go `WORKSPACE_PATH` | `config.Load` | unset 或空串 → `repoRoot/workspace`；相对值基于 repo root；绝对值与 `~` 展开按现有规则；空白字符是路径，不做 trim |
| Python `WORKSPACE_PATH` | `app.py:_resolve_repo_relative_path` | unset 或空串 → `repoRoot/workspace`；相对/绝对/`~` 与 Go 常规输入一致；空白字符保留；显式应用工厂参数绕过环境解析 |
| runner `--workspace` | runner CLI；为空时委托 `config.Load` | 未提供或显式空串都委托 loader；非空 flag 原样使用，相对路径基于 runner 当前工作目录，不做 repo root 或 `~` 解析 |
| Go → Python 查询/鉴权内部地址 | gateway `Run` / `fallbackTarget` | `BLADE_AGENT_INTERNAL_PORT` unset 或空串 → `18020`；非空值原样组成 loopback URL；开发 `--dev-fallback` 非空时覆盖查询/鉴权 origin |
| runner → Python 查询/工具内部地址 | runner `--server-url`；部署命令供应 | 没有环境 URL 回退或隐式默认；未提供和空串都返回必填参数错误；非空值继续交给既有 server API URL 校验 |
| Python → Go 历史/维护地址 | `RunnerInternalClient` 构造参数 | 未传参数 → `http://127.0.0.1:18021`；显式非空地址去掉尾部 `/` 后追加 `/api/internal/runner/`；空串是显式输入，得到相对路径，不会触发默认回退，不能据此认定是可用连接 |
| Python finalizer 就绪端口 | `runner_lifecycle.py:_wait_python_ready` | `BLADE_AGENT_INTERNAL_PORT` unset → `18020`；空串或非法数字报错；合法显式端口用于 loopback `/healthz`；与 fanout 的容错策略不同，保留现状 |
| `BLADE_RUNNER_REDIS_URL` | 部署注入；gateway、Python deps、runner CLI 消费 | gateway 未设置/空串时拒绝启动；Python 未设置/空串时没有 Redis client；runner flag 默认捕获启动时进程值，显式 `--redis-url` 优先且空串报必填错误 |
| runner enable/toggle | S1 架构要求，无运行时开关 owner | 当前源码不存在 runner 灰度开关；不能将缺少 Redis 解释为关闭聊天，也不恢复旧 Python loop |

内部地址有两个方向：18020 是 Python 查询/工具服务，18021 是 Go 历史/维护服务。两者不能共用同一个“internal URL”默认值。生产 nginx 地址和开发公网 8020 也不能替代它们。

### 保留的边界

1. 显式空进程值阻止 `.env` 的同名值写入，但 `WORKSPACE_PATH` 解析阶段仍将空串解释为默认 workspace；这两个阶段不能混为一谈。
2. Python `Path.resolve` 会解析符号链接，Go `filepath.Abs/Clean` 不解析符号链接。本项只固定常规输入与优先级，不宣称这两套语言的所有路径行为完全相同。
3. runner 在可选 workspace 的 `config.Load` **之前**捕获 Redis flag 的进程默认值；仅在 `.env` 声明 Redis 不能视为 runner flag 的可靠来源。现有开发脚本显式导出 Redis，生产由部署注入。本项不调整读取顺序。
4. `platform_config_fanout._internal_port` 是配置保存后的容错扇出策略；finalizer readiness 采用严格端口校验。两处解析并不相同，不能机械合并以“消除重复”。
5. S1 已明确不保留灰度开关，见 [S1 统一部署约定](../260929-agent-runtime-split/p9-s1.md)。移除 runner 顶部过时的“opt-in”说明，不增加任何新环境变量。

## 本项修改

- 为 `config.Load`、runner flag、Python path resolver 与 `RunnerInternalClient` 加入 owner/方向说明；runner `--server-url` 帮助明确指向 Python。
- 新增 `ba/internal/config/workspace_test.go`：7 个真实 `Load` 输入覆盖 unset/empty、进程 `.env` 优先级、绝对与空白路径。
- 新增 `ba/cmd/runner/main_test.go`：6 个真实 CLI workspace 输入覆盖默认、dotenv、进程值、空 flag、显式 flag，另有 2 个缺少/空 `--server-url` 的必填错误输入；使用无效 Redis URL 在 workspace 准备后停止，未启动网络客户端或 listener。
- 新增 `tests/test_runtime_config_ownership.py`：14 个离线输入覆盖 Python workspace 的同组优先级、绝对/`~`、Go transport 构造默认/空/显式地址，以及 Python readiness 端口默认/空/显式。
- 未找到行为相同且需要删除的本期重复解析，因此不为凑“统一”而引入通用 settings 类或跨语言 loader。

## 验证状态

资源压力期间未启动编译/pytest；负责人随后允许使用共享 overlay 临时目录和每任务缓存恢复串行定向检查。实际执行结果：

- `go test -count=1 -p 1 ./ba/internal/config ./ba/cmd/runner`：两个包均通过，各 `0.011s`。包括新增 7 个 loader 输入、6 个 CLI workspace 输入与 2 个 CLI callback 必填输入；没有启动 Redis 或 HTTP 服务。
- `python -m pytest -q -n 0 --block-external-network tests/test_runtime_config_ownership.py`：`14 passed in 0.15s`。
- `python -m pytest -q -n 0 --block-external-network tests/test_s1_lifecycle_guards.py tests/test_runner_adapter_admission.py`：`29 passed in 1.01s`。
- `ruff check` 仅检查本项 Python 源码/测试：`app.py`、`runner_client.py`、`test_runtime_config_ownership.py`，通过。
- `gofmt -l` 仅检查本项四个 Go 文件，输出为空；`git diff --check` 及已暂存 diff 的 whitespace 检查通过。

Go 首次尝试使用仓库 `go.work` 和 `GOPROXY=off`，因本机没有私有 OAuth SDK 的下载缓存而在 setup 阶段失败，未运行测试。随后使用**仓库之外的测试用 `go.work`**：只引用本工作树 `ba`，将 `github.com/blade-hq/blade-oauth/sdk/go` 解析到共享环境已有的 `v0.4.22` SDK。它与 `ba/go.mod` 的固定版本一致，没有修改仓库 `go.work`、清单或锁文件。上述通过证明本地源码与既有 SDK 的测试结果，不证明普通环境中的私有依赖下载/认证链路；最终集成仍应在正常依赖环境核验。

命令主体：

```bash
go test -count=1 -p 1 ./ba/internal/config ./ba/cmd/runner
python -m pytest -q -n 0 --block-external-network tests/test_runtime_config_ownership.py
python -m pytest -q -n 0 --block-external-network tests/test_s1_lifecycle_guards.py tests/test_runner_adapter_admission.py
ruff check tests/test_runtime_config_ownership.py server/src/blade_agent/server/app.py server/src/blade_agent/server/runner_client.py
gofmt -l ba/cmd/runner/main.go ba/cmd/runner/main_test.go ba/internal/config/config.go ba/internal/config/workspace_test.go
```

执行环境：真正 Go 编译器为 `/workspace/shared/toolchains/go/bin/go`，`/usr/bin/go` 不是 Go 语言工具链；`GOPATH=/workspace/shared/toolchains/gopath`、`GOPROXY=off`、`GOTOOLCHAIN=local`。Python 使用集成工作树现有 venv，`PYTHONPATH` 显式指向本工作树源码。`TMPDIR`、`XDG_CACHE_HOME`、`GOCACHE` 都位于 `/workspace/shared/blade-refactor-work/test-tmp/r20/`，避免已满的 `/tmp` tmpfs。该目录保留 Go、Python、regression、ruff、gofmt 日志。

没有执行 whole-tree/local_check、native extension 编译或真实部署验收。

非目标：不改默认值、dotenv 优先级、凭据、网络权限、部署拓扑、`BLADE_SKILL_PATHS`/resync（R08 所有）、依赖清单、包脚本或其余环境变量。
