# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目状态

本项目已经发布，但不要默认要求设计与实现支持向前兼容。任何向前兼容需求（包括历史数据、历史会话、旧接口、旧配置和旧行为）都必须先与用户明确确认是否需要支持；未经确认时，不要为可能无人使用的历史场景保留兼容逻辑或引入冗余代码。用户确认需要兼容后，尽量避免通过新增环境变量来实现功能或控制行为，因为这会增加部署成本，且部分既有部署无法人工调整配置；优先采用只需升级最终镜像版本即可生效的方案。
SDK 与 Server 的兼容性只保留 `1.1.1` 这一次破坏性变更规则：Server `1.1.1` 及以上拒绝低于 `1.1.1` 的 JavaScript SDK，也拒绝未声明 SDK 身份或版本的 Socket.IO 客户端（旧 SDK 没有声明能力）；集群内部代理必须显式声明 `blade-server`。除此之外禁止新增任何版本兼容校验，包括版本相等校验、滚动最低版本、独立“握手协议版本”、SDK 预检 Server 版本或面向未来的通用协商机制。alpha、beta 和正式版都由对应 Git Release Tag 注入镜像与 SDK 版本；同一次发布的镜像和 SDK 使用同一版本，但运行时不校验两者必须相等。构建脚本和 CI 也禁止再比较 `agent-client`、`agent-react`、源码 `package.json` 与 SDK 自报版本是否一致；发布版本直接注入最终产物即可。
本产品的目标用户是财务、法务、市场、产品经理等非技术人员。UI 设计、功能命名、提示文案等一律使用业务语言，避免技术术语和开发者视角的表述。
本项目开发者并非英语母语者，代码命名、注释和文档应优先使用清晰常见的英文词汇，避免生僻或过度学术化的单词。

## Agent-native 设计原则

本项目是 Agent-native 产品。Blade Agent 智能体不是被后端工作流驱动的被动执行器，而是完成大部分需要理解上下文和灵活判断的业务逻辑、决定下一步行动并根据现场情况调整方案的主体。后端负责必须确定性保证的平台能力和业务不变量。

- 优先为智能体提供清晰的目标、恰当的上下文、可靠的工具、Skill、CLI 和可观察的执行环境，让智能体自主完成业务任务。
- 默认将智能体视为可信但可能犯错的协作者，而不是会主动绕过平台规则的攻击者。对工作方法和误操作风险，优先使用提示词、Skill、工具反馈、约定和可恢复检查；只有跨用户隔离、鉴权与密钥、任意代码执行边界、数据不可逆损坏等平台安全不变量，才使用强制权限和服务端隔离。
- 不要仅为防止智能体故意绕过约定而引入额外网关、重复身份系统或复杂状态机；只有明确的威胁模型或真实风险要求时，才升级为对抗性安全设计。智能体处理的外部内容和执行的项目代码仍应视为不可信输入，继续遵守沙盒、租户隔离和权限边界。
- 业务策略、工作方法和可灵活调整的执行顺序，优先通过 Solution/角色提示词、Skill 和工具语义表达，不要为了保证智能体执行固定步骤而增加后端编排、特殊状态机或重复的会话生命周期。
- 后端代码应聚焦确定性平台职责，例如鉴权、权限、安全边界、数据持久化、事务一致性、资源隔离和传输协议；不要把可以由智能体根据上下文判断的业务行为下沉为硬编码流程。
- `blade` CLI 应保持轻薄，聚焦 Blade 平台专属能力，例如需要平台 API、鉴权、租户上下文或服务端状态的操作。对于文档处理、数据分析、媒体转换等通用能力，应先评估成熟、可离线交付的独立 CLI，优先将它安装到沙盒并通过环境说明、Skill 和工具反馈教智能体直接使用；不要为了统一入口而在 `blade` 下重复实现解析器、查询引擎或仅做参数透传的包装命令。OfficeCLI 负责 Office 文档语义处理、DuckDB CLI 负责通用数据分析，就是推荐的分工方式。
- 只有当统一封装是为了保证 Blade 必须承担的平台不变量（如鉴权、租户隔离、权限、审计、稳定协议或不可绕过的结果预算），或者外部 CLI 无法提供可靠接口时，才考虑把通用能力纳入 `blade`；实现前应明确记录这个边界理由。
- 不要因为担心智能体偶尔选择不同路径，就用越来越多的服务端分支强制其行为。应先改进提示、环境反馈和工具设计，并允许智能体根据上下文自主调整执行路径。
- 新增跨层机制前，先确认它解决的是平台必须保证的不变量，而不是试图保证某一种智能体工作方式或业务结果。
- 如果一项选择会显著影响架构、产品边界、安全或数据语义，且无法从现有需求可靠判断，应先与用户讨论并确认边界，不要直接堆叠代码或补丁；普通实现细节应自行作出合理判断并继续推进。

### 当前优先级（2026-04-08 周）

- **Mode + SessionTemplate 架构重构收尾**是本周最重要的功能：完成测试修复、CI 行数检查、`template_id`/`mode_change` 事件链路和相关文档更新

## 开发环境配置

首次搭建开发环境请参考 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

### 本机 Box 容器部署的源码映射开发（重要）

本机（ly 这台机器）的 Blade 全家桶跑在 Docker 容器里（`box-ba` 等），**不是**本地 dev server（8020/5927）。本仓库源码已通过 bind mount 映射进 `box-ba` 容器，配置文件 `/opt/box-deploy/agent/blade-agent/docker-compose.dev.yaml`（含机密，权限 600）：

- **映射清单**：本仓库 `core/src`、`host/src`、`server/src`、`web` → 容器 `/app` 对应位置。Python 直接跑源码 `.py`（正式镜像内是编译的 `.so`，挂载后以本地源码为准）
- **改后端 Python 代码**：`/opt/box-deploy/agent/blade-agent/dev-ba.sh restart`（等约 15-20 秒就绪）；首次或增删挂载后 `dev-ba.sh up`
- **改前端 `web/src` 后必须先重新构建**：`cd web && pnpm build`，再 `dev-ba.sh restart`。容器只服务 `web/apps/web/dist` 构建产物，只改源码不生效；"改完重启没变化"最常见原因就是忘了 build
- **数据安全**：会话 DB 在 `/app/workspace/.sessions.db`（bind mount），用户目录、`frontend_config` volume 均持久化，重启/重建不丢数据
- **版本漂移**：容器镜像为 `v1.2.1-alpha.1`（build commit `7c3b32f8`），本地代码更新（含未打 tag 的 `update_plan` 等改动）；挂载后容器跑的是本地源码
- 若重跑 `deploy.sh` 发版，dev 挂载会被替换，需重新 `dev-ba.sh up` 应用

## 常用命令

```bash
# Python 依赖安装 (UV workspace, Python 3.12+)
uv sync

# Server (FastAPI + Socket.IO, port 8020)
# 必须用 uv run 启动，直接用 uvicorn 会使用系统 Python 导致依赖缺失
# 禁止使用 reload：后端会写入 workspace/ 会话文件，reload 会监听到这些写入并重启，导致 WebSocket 断开和发送卡住
uv run uvicorn blade_agent.server.app:create_app --factory --port 8020

# 如需重启后端并清理 8020 端口：
# 禁止使用 `lsof -ti tcp:8020 | xargs kill`（会杀前端 dev server）
# 禁止使用 `kill $(lsof -nP -tiTCP:8020 -sTCP:LISTEN)`（会杀 OrbStack 端口转发进程，导致 Docker 引擎挂掉）
# 正确做法：先查看再精确杀
lsof -nP -iTCP:8020 -sTCP:LISTEN   # 先看清进程名和 PID
kill <只杀 uvicorn/python 的 PID>   # 不要杀 com.orbstack 进程

# Web 前端 (Vite, port 5927, 自动代理 /api 和 /socket.io 到 8020)
cd web && pnpm install && pnpm dev
# Python 全量快速回归（特殊仓库路径用例必须单独串行）
uv run pytest -q -n 4 --dist loadfile --timeout=30 --durations=20 \
  --deselect tests/test_server_frontend.py::test_create_app_resolves_default_paths_from_repo_root
uv run pytest -q -n 0 --timeout=30 \
  tests/test_server_frontend.py::test_create_app_resolves_default_paths_from_repo_root
# 定向测试
uv run pytest tests/test_tasks.py              # 单个文件
uv run pytest tests/test_tasks.py::test_name   # 单个用例

# Lint
uv run ruff check core/src/ host/src/ server/src/ tests/
cd web && pnpm lint                             # Biome
cd web && pnpm typecheck                        # TypeScript

# Blade CLI（Go 1.22+，沙盒内随后端注入鉴权，供智能体调用）
cd cli && make build                            # 当前平台，产物 cli/dist/blade
cd cli && make build-all                        # 沙盒镜像用 linux amd64/arm64
cd cli && make test                             # go test ./...
```

> 本机 Box 通过 bind mount 调试源码时，只映射 `core/host/server/web` 不会更新镜像内的 `/app/cli/dist/blade`。修改 `cli/` 后必须为 Box 的 Linux 架构重新构建 `cli/dist/blade`（同架构环境可用 `make build-all`），将 `cli/dist` 挂载到 `/app/cli/dist`，并重建 `box-ba`；仅重启或重建沙盒仍会注入旧 CLI。

### Python 测试性能与并行约定

- Python 默认测试集的 CI 目标是每个分片不超过 30 秒。CI 使用 6 个基于 `.test_durations` 的耗时均衡分片，每个分片固定 `-n 4 --dist loadfile`；不要改为全局 pytest `addopts`，也不要随意改成 `load`、`worksteal` 或 `loadscope`。
- 新增测试必须可重复、默认离线且适合 `loadfile` 并行。测试间不得依赖执行顺序、其他 worker 的进程内全局状态、仓库根目录中的可变文件或固定端口；文件和数据库优先放在 `tmp_path`。
- 单元测试禁止用长时间 `sleep` 等待状态变化。优先注入零延迟、fake clock、事件或有上限的条件轮询；fake client/provider 测试只 stub 与断言无关的完整启动、安装和探测流程。
- 真实外部网络/服务测试标记为 `e2e`，真实 Docker/沙盒测试标记为 `docker` 或 `requires_docker`，必须依赖宿主 subprocess、信号或后台进程语义且无法快速稳定运行的测试标记为 `process`。不得用 marker 掩盖本可修复的慢测试或竞态。
- 会写仓库 workspace、使用进程级单例或无法 worker 隔离的少数用例必须显式从并行集合排除并串行补跑；新增此类例外时要在 `local_check.sh` 和 CI 同步维护，并说明不能使用 `tmp_path` 的理由。
- 大参数化用例必须提供短而稳定的 `ids`，禁止把大型 payload、二进制内容或随机值展开进 node ID，避免 `.test_durations` 膨胀和分片失效。
- 新增、删除、重命名慢测试，或分片明显失衡时，必须在干净环境串行刷新耗时基线；不要手工编辑 `.test_durations`：

```bash
uv run pytest -q -n 0 --store-durations --clean-durations
uv run python scripts/compact_test_durations.py
uv run python scripts/compact_test_durations.py --check
uv run python scripts/check_test_shards.py
```

- 修改测试基础设施、全局 fixture、marker 选择或分片配置时，必须证明 6 个分片的并集与默认 collection 一致、没有重复，并单独验证被排除的串行用例。`local_check.sh` 与 CI 中的 collection/baseline 校验不得删除。

## 架构

UV workspace monorepo，3 个 Python 顶层模块通过 namespace package `blade_agent` 共享命名空间，外加一个独立的 Go CLI：

```
core (协议+agent loop)
  ↑
host (所有实现)
  ↑
server (传输+投影)
  ↕ REST + WebSocket
web  (React 19 + Vite, pnpm monorepo)

cli  (Go CLI, 独立 Go module, 沙盒内通过 REST 调用 server)
```

**core** (`blade-agent-core`) -- 无上游依赖，约 300 行，只含协议与纯逻辑
- `runtime/loop.py`: `agent_loop()` 纯函数 -- 调用 LLM → 解析 tool calls → 执行 → 累积历史 → 重复，所有依赖通过参数注入
- `runtime/types.py`: 核心数据类型 (`ToolSpec`, `ToolResult`, `ToolCallContext`, `LLMRequestConfig`, `AgentLoopResult`)
- `runtime/events.py`: 事件系统 (`Event`, `EventHandler`, `emit()`)
- `hooks.py`: 生命周期钩子 (PreToolUse, PostToolUse, Stop, ChatStart)，支持 allow/deny 语义
- `protocols/`: 执行能力协议 (`CommandRunner`, `FileSystem`, `SkillRunner`)、工具协议 (`ToolProvider`, `ToolApproval`)、存储协议 (`HistoryStore`)、LLM 协议 (`LLMClient`)

**host** (`blade-agent-host`) -- 依赖 core，所有具体实现
- `engine.py`: 顶层装配入口，组装所有 services（ToolRegistry + ToolProviders + SessionManager + ExecutionRuntime + LLMClient + SkillRegistry + MemoryStore + ChatOrchestrator）
- `execution/`: `LocalExecutionRuntime` 实现 CommandRunner + FileSystem + SkillRunner，含 SandboxProvider、BackgroundManager
- `sessions/`: `JsonlHistoryStore`（实现 HistoryStore 协议）、`SessionIndex`（SQLite）、`ContextBuilder`（build_llm_context）; 历史存储 + 上下文构建 + `SessionTemplate` + `ModeSpec`
- `llm/`: 无状态 `LLMClient` 实现，OpenAI 兼容层 (OpenRouter, MiniMax, Qwen, Kimi 等)
- `skills/`: `SkillRegistry`（本地 Catalog + Blade Hub 搜索/下载）、`SkillUseService`（`blade hub skill` 的后端与历史 `tools.py` MCP 兼容层）
- `tool_host/`: `ToolRegistry`（注册/命名空间/分发）、各 `ToolProvider`（Bash/File/Fork/Builtin/LangChain）、`SkillKernel`（技能解析/读取/执行内核，供 SkillUseService 复用）、`SkillReadToolProvider`（planning 模式专用只读 `ReadSkill`）
- `orchestrator/`: `ChatOrchestrator`（聊天编排）、`PromptBuilder`（固定顺序提示词构建）; 聊天编排 + 固定顺序提示词构建
- `projections/`: `ProjectionBuilder`（事件 → TurnProjection）、`TurnProjection` + `PatchEnvelope` 数据结构
- `memory/`: `MemoryStore`

**server** (`blade-agent-server`) -- 依赖 host，传输层 + 投影层
- `create_app()` 工厂函数，REST routes + Socket.IO 实时流
- 统一登录由 `blade-auth-client` 装配（`auth_setup.py` + `auth.py` 本地 users 表），路由: `/api/auth/*`, `/api/sessions/*`, `/api/tasks/*`, `/api/skills/*`
- `SocketBridge`: 将 Engine 事件转换为 turn:start / turn:patch / turn:end 投影事件并广播
- REST 历史 API 返回 TurnProjection 列表，与流式通道结构一致
- Socket.IO 事件: `session:subscribe/unsubscribe`, `chat:send` (支持 planning mode), `chat:stop`

**web** (pnpm monorepo)
- `packages/core` (`@bladeai/agent-core`): Zustand stores (7 个)、API client (REST + Socket.IO)、Chat 和 Plan 组件、Arktype schemas、custom hooks (useChat, useSession, useSkills)
- `apps/web` (`@agent/web`): Vite + React 19 + Tailwind CSS 4 + Wouter 路由，业务域组件 (runtime, session, skill, task, preview)
- **App Dev / Factory V3**（`/projects/p/<proj_id>/chat` 路由）：当前正式的软件工厂入口。Vibe Coding / Vibe Coding V2 / Factory V1 / Factory V2 均为老版本，测试和验证时必须使用 Factory V3 路径
- **Studio 构建态**（`/studio` 路由）：资源管理界面，各模块开发指南见 [docs/studio-dev-guide.md](docs/studio-dev-guide.md)

**cli** (Go CLI, module `github.com/so2liu/blade-agent/cli`) -- 独立 Go module（不在 UV workspace 内），编译进沙盒镜像
- **使用者是 Blade Agent 智能体本身，不是终端用户、也不是运维**：它是智能体在沙盒里调用后端能力（记忆、历史会话、应用发布）的工具，因此命令设计 agent-friendly（语义化输出、token 友好）。设计与文案不要从人类用户/运维视角出发
- **保持薄客户端边界**：优先承载 Blade 平台 API 和平台不变量，不作为所有沙盒能力的统一代理。通用能力优先预装独立 CLI，由智能体直接组合调用
- 入口 `cli/main.go`，cobra 命令在 `cli/internal/cmd/`，HTTP 客户端在 `cli/internal/client/`，输出/jq 裁剪在 `cli/internal/format/`
- 命令组: `blade hub`（搜索、安装、加载和发布 Hub 上的 Skill/Solution/Template）、`blade memory`（记忆搜索/列举/读取/写入）、`blade session`（历史会话列举/搜索/查看文件/复制文件）、`blade deploy` / `blade undeploy`（应用发布/下线）、`blade version`
- 纯 noun-verb 命令；默认输出语义化文本，`--json` + `--jq <expr>` 在 CLI 端裁剪字段，进入 agent context 前减少 token
- 沙盒内运行时后端自动注入 `BLADE_API_URL` / `BLADE_API_TOKEN`，无需配置；本机调试用 `--api-url` / `--api-token` 或同名环境变量覆盖
- 退出码区分输入错(2)/鉴权或配置错(4)/服务错(5)/网络错(6)
- 平台提示词只告知智能体使用 `blade --help` 发现命令；不再生成或挂载 `blade-cli` Skill

## 关键约定

- Python namespace packages: `core/src/blade_agent/core/`, `host/src/blade_agent/host/`, `server/src/blade_agent/server/` -- `blade_agent/` 下无 `__init__.py`
- `.env` 从项目根目录加载 (config.py 向上遍历至 `.git` 所在目录)
- `configs/` 目录未纳入 git（仅 `configs/oauth_config.yaml` 被 gitignore，但整个目录从未 track）；在 git worktree 中需手动 symlink：`ln -s <主仓库>/configs <worktree>/configs`
- `skill_source_paths` 是统一的多技能源模型；运行环境通过 `.env` 的 `BLADE_SKILL_PATHS` 注入多个技能源目录（多个路径以 `os.pathsep` 分隔）；新 Session 会自动快照到 `skill_root`；运行期用 resync 刷新
- Hatchling 作为 Python build backend
- Web 端: Biome (line width 100, double quotes, no semicolons), Vite dev server 代理后端
- `SessionTemplate` ID 和 `ModeSpec` ID 使用 `StrEnum`
- **`SessionTemplate` 已废弃**：仅保留 `ship_attack` 条目；禁止再向 `SessionTemplate` 注册表新增条目；所有新顶层包必须以 Solution 形态实现（详见 `host/src/blade_agent/host/solutions/` 与 `docs/specs/260506-solution-architecture/`）。历史 `vibe_coding` 会话不再受支持。
- **Skill 与 Hub 分层**：本地 Skill 已在系统提示中给出文档路径，智能体直接读取；搜索、安装、加载、更新远程 Skill 统一走 `blade hub skill search/install/use/update`。代码型 Skill 的工具通过沙盒内 `mcp2cli` 调用，不再提供 `blade skill run`；历史 `tools.py` 由内部 MCP stdio 适配器兼容，新 Skill 直接声明标准 MCP stdio server。planning 模式仍保留只读 `skill:ReadSkill`，因其白名单无 Bash。
- **React 前端禁止滥用 `useEffect` 和 `useRef`**：除非万不得已（DOM 测量、第三方库集成、定时器 cleanup 等），否则不要使用。优先使用成熟的包（如 TanStack Query 替代 fetch+useEffect、`use-stick-to-bottom` 替代自动滚动、`react-intersection-observer` 替代 IntersectionObserver），次优选择是参考 GitHub 高星项目的实现。派生状态用 `useMemo` 内联计算，数据获取用 `useQuery`，状态管理用 Zustand。需要在回调中读取最新 props/state 时，用 `useEffectEvent` 替代 `useRef` + 手动赋值的模式
- **Zustand selector 禁止在组件中返回新对象/数组**：`useStore((s) => ({ a: s.a, b: s.b }))` 每次渲染创建新引用 → 无限重渲染。必须拆成多个原子 selector `useStore((s) => s.a)` + `useStore((s) => s.b)`，或使用 `useShallow` wrapper
- `/plan-dev` 页面是 Plan UI 的独立开发调试页面，不要删除，方便未来迭代和 debug
- **流式/历史一致性**: WebSocket 流式输出与 REST 历史加载必须产生相同的事件序列和渲染结果（唯一例外：流式时 LLM token 逐字到达，历史加载时合并为完整消息）。新增前端事件路径时，必须同时验证流式和历史两个通道
- **前端（web/ 全部代码）禁止使用原生 `fetch` 调用后端 API**：必须使用 `@blade-hq/agent-kit/react` 的 `apiFetch` / `apiFetchResponse`，它会自动携带 bearer token。原生 `fetch` 只靠浏览器 cookie，当 token 用户和 cookie 用户不一致时后端会按错误的 user_id 处理，导致 403/404（线上曾因此出现项目创建、导出、删除接连失败，删除失败还导致用户反复新建同名项目）。唯一例外是非 blade-agent 的外部请求（如 `probePort` 探测服务端口）
- **「调试日志」功能（路由 `/debug/:sessionId`）是内部调试工具**：相关 REST client / schemas 必须放在 `web/apps/web/src/` 内部，**禁止**加到 `web/packages/agent-kit/` SDK 包，避免泄露到第三方接入方。后端 endpoint 同样不对外宣传。
- **术语边界**: `rewind` 指历史回溯/检查点恢复，`replay` 指按历史会话回放，两者不是同一个功能。
- `mode_change` 事件格式固定为 `{kind: "mode_change", data: {from: "...", to: "..."}}`
- `entry_type` 已废弃，统一改用 `template_id`
- **LLM 工具参数中的长度限制必须用"词数"而非"字数"**：LLM 通过 tokenizer 理解文本，token 没有字数概念，只有词数。例如 `description` 参数应写"5 词以内"而非"10 字以内"
- **Python 正式镜像源码保护**：Release 构建将 `core/src/`、`host/src/`、`server/src/` 的常规模块编译为目标架构 CPython 原生扩展。依赖源码路径、AST 或子进程复制的文件由 `scripts/build_native_extensions.py` 显式保留；不得在这些保留文件中放置核心算法或秘密
- **发版请求必须使用 release Skill**：当用户提到发版、发布 alpha/beta、正式版、hotfix、版本号、打 tag 或 GitHub Release 时，必须完整读取 `.claude/skills/release/SKILL.md`；它是分支与发版规则的唯一完整来源。
- **发版前必须确认完整 tag**：每次收到发版请求，先检查真实 Release、tag 和 workflow 状态，给出建议的完整 tag、建议理由、source SHA 和产物范围，再询问用户明确确认要发布的完整 tag。即使建议结果唯一或用户最初已经指定 tag，也不得省略确认；用户未明确回复完整 tag 前，不得创建 Release、Pre-release、tag 或触发发布 workflow。用户指出的误发结果不得作为建议基准。
- **永久发布规则**：功能只进 main；旧线确需 hotfix 时才从最新正式 tag 创建 `release/X.Y`；alpha、beta 通过 GitHub Pre-release 创建 `vX.Y.Z-alpha.N`、`vX.Y.Z-beta.N`，正式版通过 GitHub Release 创建 `vX.Y.Z`，禁止手动 push `v*` tag；三个阶段都从明确 commit 重新构建镜像并发布同版本 JavaScript/Python SDK；主应用镜像 tag 不覆盖、不复用，也不提供浮动分发 tag。完整支持与保留规则以 release Skill 为准。
- **`host/tool_host/` 下禁止直接 IO/进程调用**：禁止 `import subprocess`、调用内建 `open()`、`Path.read_*/write_*`、`asyncio.create_subprocess_*` 等。路径解析必须通过 `host/paths.py` 的 `resolve_tool_path()`（返回 `ResolvedWorkspacePath`），文件读写通过 `ctx.runtime.file_system`，命令执行通过 `ctx.runtime.command_runner`。`_document_readers.py` 因调用 LibreOffice/antiword 是临时例外，后续应迁移到 `command_runner`
- **Headless 干活模式**是 `chat:send` 的请求级选项（`headless=true` + 可选 `output_schema`），正交于 mode/solution、复用 executing：host 在 `_run_chat` 统一装配——注入 per-request `submit_result` 工具（入参 = `output_schema` 合并强制的 `err_msg`，无 schema 时为 `result`+`err_msg`）、裁剪 `builtin:AskUserQuestion`/`fork:Agent`、自动审批、清空 `pause_on_tools`、追加提示词约束；智能体调用 `submit_result` 即终止（core 的 `terminal_tools`），最终结构化结果经 `chat:end.result` 下发。两端 SDK 用 `client.headless.run(prompt, schema?)`。注意：headless 会自动审批 Bash/File 等工具，只应对可信会话开放。
- **禁止引入外部 CDN / 互联网依赖**：项目部署在离线断网环境，所有前端资源（字体、CSS 框架、JS 库）必须本地化。字体文件放在 `web/apps/web/public/fonts/`，Tailwind Play CDN 已替换为本地 `web/apps/web/public/tailwindcss.js`（供 `html_render.py` 的 iframe 预览使用）。新增任何 HTML/CSS 中的外部 URL 前务必确认有本地替代。例外：如果生成的是研发内部查看的中间 HTML 文档（如调研报告、方案草稿、临时分析页），且不作为产品功能、离线交付产物或用户可访问页面发布，可以使用 CDN 以提高制作效率；正式交付或会进入仓库/产品运行路径的 HTML 仍必须使用本地资源。
- 禁止直接推送到 main 分支，必须通过 PR 来更新 main 分支的代码
- **PR 规模：目标 ≤ 8 个变更文件**，超过 20 个先考虑拆分。文件数是 review 意见数最强的预测变量（1–2 文件 1.60 条 → 20–49 文件 7.59 条 → 50+ 文件 12.97 条）。**按可交付的用户价值拆，不要按架构层拆** —— 按层拆会制造"另一层没跟上"的问题
- **PR 描述里写明"本 PR 不做什么"**：未修复 review 意见的第一大原因（24.8%）是"真问题但超出本 PR 范围"

### Git 操作与提交信息

**GitHub 操作工具：**
- 所有 AI 操作 GitHub 时必须通过终端调用本地 `gh` CLI，禁止使用 Codex 内置的 GitHub 工具、连接器或共享账号能力。多人可能共用同一个 Codex 账号，内置工具可能以错误的 GitHub 用户身份执行操作；本地 `gh` 的认证身份才是唯一可信身份。
- 默认直接执行所需的 `gh` 命令，不要预先检查 CLI 是否安装或是否登录。只有命令实际因 `gh` 未安装而失败时，才使用当前系统的包管理器安装；只有实际因未登录或账号错误而失败时，才引导用户执行 `gh auth login` 登录或切换账号，然后重试原命令。
- 创建、查看、编辑、评审、合并 PR，以及操作 issue、release、workflow 等 GitHub 资源，一律使用本地 `gh` CLI。

**PR 合并策略：**
- 所有 PR 必须使用 squash merge，统一执行 `gh pr merge <PR编号> --squash`；禁止使用 merge commit 或 rebase merge，避免 PR 内的中间 commit 散落到主分支历史。

**Git 操作策略：**
- **无需许可**: 只读操作如 `git status`, `git diff`, `git log`, `git show` 等
- **可自行执行**: `git add` / `git commit`——完成一个阶段性、已验证（相关 lint/测试通过）的改动后，应自行提交，保持提交小而聚焦、信息符合下方格式；提交前确认不在 main 分支（在 main 上先建分支）
- **需要用户明确指示**: `git push`、`git merge`、`git rebase`、`git reset --hard`、打 tag 等一切影响远端或改写历史的操作；禁止自行 push
- 不确定改动是否该入库时（如实验性代码、用户手改过的文件），先问再提交
- GitHub PR 描述使用 `gh pr create/edit --body-file`（或 heredoc）而非 `--body "...\n..."`，避免换行符转义问题
- 如果 PR 对应某个 issue，在 PR 描述开头加 `Closes #<issue号>`，PR 合并时 GitHub 会自动关闭该 issue
- 开发过程中发现 bug 或问题但不便立刻修复时，通过 `gh issue create` 提 issue 记录，不要忽略

**提交信息格式：**
- 以下列前缀之一开头，后跟冒号: build, chore, ci, docs, feat, fix, perf, refactor, revert, style, test
- **提交信息主体采用中文**，前缀保持英文
- **PR 标题和描述同样使用中文**
- 首字母小写
- **完成功能/任务时，按上述 Git 操作策略自行 commit（但不 push）**
- **提交描述规则：**
  - 小改动不写描述，避免描述变更细节
  - 仅当摘要行不足以传达完整上下文时才添加描述
  - **禁止在描述中包含 "Generated with Claude Code"、"Co-Authored-By: Claude" 或类似归属信息**
- 可选择在前缀后的括号中包含 scope
- 示例：
  - `feat: 添加语义搜索支持`
  - `fix(executor): 修复 agent loop 中的内存泄漏`
  - `refactor(planner): 将规划逻辑拆分为独立模块`
  - `docs: 更新安装说明`
  - `test(tasks): 添加任务追踪单元测试`
  - `chore: 更新依赖`

常用 scope（基于项目架构）：
- **Core 模块**: `engine`, `executor`, `llm`, `session`, `planner`, `mcp`, `skills`, `events`, `hooks`
- **Executor 子模块**: `agent-loop`, `fork`, `background`, `tasks`, `compaction`
- **Server**: `api`, `auth`, `routes`, `socketio`
- **Web**: `ui`, `chat`, `plan`, `stores`, `schemas`
- **CLI**: `cli`
- **其他**: `build`, `ci`, `deps`, `config`

### 分支命名

- 分支名以类型前缀开头，使用 `/` 层级（例如：`feat/...`, `fix/...`, `refactor/...`）

## 需求与设计工作流

实现新功能时，遵循以下结构化工作流：

### 0. 改动前的覆盖面自查

**做任何 feature 改动前，先阅读 `.claude/skills/coverage-scan/SKILL.md`。**

### 1. 需求分析
收到新需求时，先澄清问题和需求，再进行实现。

### 2. 需求文档
使用 EARS（Easy Approach to Requirements Syntax）方法论创建需求文档：
- 保存路径: `docs/specs/YYMMDD-feature-name/requirements.md`（例如 `docs/specs/260304-semantic-search/requirements.md`）
- **语言：所有 spec 文档（需求、设计、任务）必须用中文撰写**
- 格式：

```markdown
# 需求文档

## 简介

需求的简要描述

## 需求

### 需求 1 - 需求名称

**用户故事：** 作为 [用户类型]，我想要 [目标]，以便 [好处]

#### 验收标准

1. 当 <可选前提条件> 时，如果 <可选触发条件>，那么 <系统名称> 应该 <系统响应>
2. 当选择"静音"时，笔记本电脑应该禁止所有音频输出
3. ...
```

### 3. 技术设计
需求确认后，创建技术设计文档：
- 保存路径: `docs/specs/YYMMDD-feature-name/design.md`
- **语言：用中文撰写**
- 包含：
  - 架构概览
  - 技术栈与选型
  - 数据库/API 设计
  - 测试策略
  - 安全考虑
  - 适当使用 Mermaid 图表

### 4. 任务拆分
将实现拆分为具体任务：
- 保存路径: `docs/specs/YYMMDD-feature-name/tasks.md`
- **语言：用中文撰写**
- 格式：

```markdown
# 实施计划

- [ ] 1. 任务描述
  - 具体子任务 1
  - 具体子任务 2
  - _需求：相关需求编号_

- [ ] 2. 另一个任务
  - 详细信息
  - _需求：相关需求编号_
```

### 5. 实现
所有文档审查确认后才开始实现。实现过程中同步更新任务状态。
