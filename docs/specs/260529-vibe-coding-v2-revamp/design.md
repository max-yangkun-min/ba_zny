> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 技术设计 — Vibe Coding V2 优化与替换 V1

> 本文配合 [requirements.md](./requirements.md) 阅读。关键决策编号沿用 D-01 ~ D-07。

## 一、架构概览

本次改动横跨 host / server / cli 三个模块（前端只改入口一处），核心是让提示词把「模板选择、端口约定、用户访问地址、UI 控制」一次性对智能体讲清楚，从而消除困惑。

预览控制**复用现成的 `_meta.ui` 协议**（见 `docs/specs/260417-meta-ui-revival`），不自建新链路。`#821` 合并后，`host/_tool_meta_scan.py:collect_meta_candidates` 会扫描 top-level / `.result` / `.data` 以及它们的 `output` 字段——**Bash/CLI 命令的 stdout 是带 `_meta.ui` 的 JSON 时即被提取**，由 `_tool_ui_meta.py:extract_tool_ui_payload` 剥离内层 `_meta` 并写回。前端 `event-bridge.ts` 按 `target` 渲染（`preview` → 右侧预览面板，`inline` → 对话内嵌 `ResourceIframe`）。该机制现已可用。

数据流：

```mermaid
flowchart LR
  subgraph Sandbox[沙盒容器]
    Agent[智能体]
    CLI["blade ui --url / --html"]
  end
  subgraph Host[host 投影层 · 已有]
    Scan["_tool_meta_scan + _tool_ui_meta"]
  end
  subgraph Web[前端 web · 已有]
    Bridge[event-bridge]
    Panel["target=preview → 右侧预览<br/>target=inline → 对话内 ResourceIframe"]
  end

  Agent -- "blade ui --url http://<用户host>:30000" --> CLI
  CLI -- 'stdout: {"_meta":{"ui":{...}}}' --> Scan
  Scan -- "tool_ui block" --> Bridge
  Bridge --> Panel
```

## 二、模块设计

### 模块 A — 多模板按需选用（D-01）

**现状**：`init/run.sh` 无脑 `cp -R _templates/basic-app/. $WORKSPACE_DIR/`，把 basic-app 铺到工作区根。`coding_templates/` 下有 `basic-app`（Vite+React 前端 + FastAPI 后端）、`electron-app` 两套。

**改动**：

1. **删除 electron 模板**：`coding_templates/electron-app/` 移除（不在产品方向内）。本次模板只保留 **react+fastapi 一套**（沿用 `basic-app` 目录名，避免破坏 V1 对 `coding_template:"basic-app"` 的引用）。
2. **搭好多模板机制（本次只放一套）**：`init/run.sh` 不再把模板铺到工作区根，而是把 `_templates/` 下每套模板复制进 `$WORKSPACE_DIR/.code_templates/<name>/`。智能体按需 `cp -R .code_templates/<name>/. ./`。
3. **提示词硬写清单**（D-01 用户决策：不动态扫描）：在 `AGENTS.md.j2` 里直接列出可用模板（当前一行 `basic-app`）。**不**给 `SolutionRenderContext` 加 `templates` 字段、**不**扫描目录——保持简单；将来加 cpp 等模板时在提示词补一行即可。

**取舍**：本次只一套，机制（隐藏目录 + 按需 cp）先搭好，为后续 cpp 模板（连同沙盒镜像加 g++/cmake）铺路；清单硬写而非动态扫描，避免单套时的过度设计。

**后续（不在本 PR）**：cpp 模板 + 沙盒镜像 C++ 工具链（当前镜像 `apt-get purge -y build-essential`，无编译器）单独 PR。

### 模块 B — 端口约定统一（D-02）

**现状根因**：模板 `vite.config.ts` 写死 `port: 5173` 和 `proxy.target: http://localhost:80`，提示词第 35 行还要求智能体「启动前手动改成 5001」——提示词与代码两层不一致，是困惑主源。

**改动**：

1. `coding_templates/basic-app/frontend/vite.config.ts`：`port: 5173 → 5000`；所有 `proxy.target: http://localhost:80 → http://localhost:5001`（含 `/api`、`/socket.io` 等）。
2. 提示词删除「启动前要改成你实际绑的后端端口」一句，改为「模板已配好指向 5001，无需改动」。

**约定**：容器内 **前端=5000、后端=5001**，写进模板与提示词，二者一致。

### 模块 C — 用户访问地址：后端自动检测，注入提示词端口表（D-03，重做）

**问题**：智能体要拿到「用户实际访问的地址」用于两件事——把应用推给用户预览（`blade ui --url`，URL 要在用户浏览器里可达）、以及告知用户访问地址。早先设计用环境变量 `BLADE_PUBLIC_HOST=host.docker.internal` 是错的：`host.docker.internal` 只在容器内可解析，塞进用户浏览器 iframe 必白屏。

**方案**（用户决策：后端自动检测、不前端传；地址须跟随**当前访问设备**，不能创建时存死——否则换电脑打开同一 session 会过期）：

1. **跟随当前 socket 连接动态取**：用户打开某 session 页面时浏览器建立 socket 连接，握手 environ 里的 `HTTP_X_FORWARDED_HOST`（优先）/ `HTTP_HOST` / `HTTP_ORIGIN` 就是这台设备的真实访问 host，`HTTP_X_FORWARDED_PROTO` 决定 http/https。后端在 `connect` / `session:subscribe` 时取出，写入该 session 的**运行时状态**（每次连接刷新，**不持久化**）。
2. **每次构建提示词动态渲染**：`build_prompt` 时从运行时读当前 access host，端口表从「容器端口 ↔ 宿主端口」升级为「容器端口 ↔ **用户访问地址**（`http://<host>:<host_port>`）」。这是「用当前 host 渲染本就存在的端口表」，不是额外每轮注入一段 reminder。
3. **换设备自动更新**：换电脑 = 新 socket 连接 = 刷新运行时 host，下一轮对话构建的提示词端口表即为新设备地址。边界：换设备后只看不发消息时提示词不重建（下次 chat 才用新值），可接受。
4. **连通性自测**：提示词指明自测用容器内 `localhost:容器端口`（容器可达，验证服务起没起）；用户视角是否可达由端口映射（平台保证）+ 前端 iframe 实际加载共同体现。**不再使用 `host.docker.internal`**。

**实现链路**：socket `connect`/`session:subscribe` handler（`server/.../socketio_handlers.py`）拿连接 environ host → 写入 session 运行时（如 `RuntimeEnvStore` 同类的会话级运行时存储）→ 经 `engine` 一路传到 `PromptBuilder.build_prompt` 渲染端口项的 `access_url`。

**待 Codex 核实**：本地 dev 下 blade web 的 Vite proxy 是否把浏览器 `Origin`/`Host` 透传到后端 socket 握手 environ（生产反代是否设 `X-Forwarded-Host`）；若握手 environ 拿到的不是用户访问 host，需在 socket 层补正确读取或部署侧配置。

**不再涉及**：`compose_blade_cli_env` 不新增环境变量；不在创建 session 的 REST 请求里检测；`app_publish.py` 的 `PublishService(public_host="{HOST}")` 既存问题仍不在范围。

### 模块 D — `blade ui` 控制用户界面（D-04 + D-05，复用 `_meta.ui`）

**定位**：`blade ui` 是「智能体控制用户界面」的统一入口，比专用的 `blade preview` 通用——既能把应用 URL 推到右侧预览，也能把 HTML 卡片塞进对话。它是**纯本地命令**，不碰后端，只把参数格式化成 `_meta.ui` JSON 打到 stdout，由 `#821` 起可用的 Bash `output` 字段提取链路完成展示。符合 CLAUDE.md 对 CLI「使用者是智能体本身、agent-friendly」的定位。

**为何不复用 `RenderHtml` 工具就够**：`RenderHtml` 面向「让模型生成带样式卡片」（自动注入 Tailwind、postMessage bridge），而智能体在沙盒里更自然的动作是「跑命令」；`blade ui --url` 把已经跑起来的应用推到右侧预览，是 `RenderHtml` 覆盖不到的核心用例。

**CLI 设计**（Go，新增 `cli/internal/cmd/ui.go`，`root.go` 注册 `newUiCmd()`）：

| 形式 | 默认 target | 说明 |
|---|---|---|
| `blade ui --url <url>` | `preview`（右侧） | 推一个 URL 到右侧预览，预览应用最常用 |
| `blade ui --html <file>` | `inline`（对话内） | 读文件内容作 HTML 卡片嵌入对话 |
| `--inline` / `--preview` | 覆盖默认 target | 显式指定展示位置 |
| `--title <t>` | — | 可选标题 |
| `--height <n>` | 240 | 可选，inline iframe 高度 |

- `--url` 只接**完整 URL**：智能体直接用提示词端口表里的「用户访问地址」。`blade ui` 不查端口映射、不依赖后端。
- `--html` 直接把文件内容作为 `resourceHTML`，**不**自动注入 Tailwind（与 `RenderHtml` 工具区分）。可加 200KB 上限与文件存在校验，对齐 `RenderHtml`。
- `--url` 与 `--html` 互斥，必须二选一。

**stdout 输出格式**（被 `_tool_meta_scan` / `extract_tool_ui_payload` 提取的契约）：

```json
{"message":"已在右侧打开预览。","_meta":{"ui":{"resourceUri":"http://<用户host>:30000","target":"preview"}}}
```
inline HTML 时：
```json
{"message":"已渲染卡片。","_meta":{"ui":{"resourceHTML":"<...>","target":"inline","height":240,"title":"报告"}}}
```

> 字段对齐 `_tool_ui_meta.py`：URL 用 `resourceUri`；`target` ∈ {`preview`,`inline`}；带顶层 `message` 让对话里有可读文本。

**前端**：零改动。`target:"preview"` 由 `event-bridge.ts:806` 起的逻辑推入右侧预览；`ui-store.pushArtifact()` 展开右侧面板并切到 `preview`。`target:"inline"` 渲染为对话内 `ResourceIframe`。

**Scope 边界**：本次不做「隐藏/收起预览」——`_meta.ui` 是「推送一次展示」语义，推新内容即更新。

### 模块 E — 入口替换 V1（D-06）

**现状**：`HomePage.tsx` 的 `isAppDevMode` 分支调用 V1 专有 `createVibeCodingSession({coding_template:"basic-app"})`，标 `template_id:"vibe_coding"`，导航 `/chat/:id`。

**改动**：该分支改为创建 V2 Solution session：
- `sessionsApi.createSessionWithRequest({ intent, solution_id: "vibe-coding-v2", model })`，标 `solution_id`，导航 `/sol/vibe-coding-v2/sess/:id`（`App.tsx` 已有该路由 → `SolutionShell`）。
- 不保留 V1 分支（需求是「替换」非「并存」）。V1 的 `createVibeCodingSession`、`VibeCodingPage`、`/studio/vibe-coding` 路由、`VibeCodingPreviewPanel`、后端 V1 store、`SessionTemplate.VIBE_CODING` 条目**全部保留不动**，历史 V1 会话仍可打开（D-06#2）。

**已确认依赖**：前端 `CreateSessionRequest` 与 `toCreateSessionPayload()` 已含 `solution_id`；后端 `/api/sessions` 的 `CreateSessionRequest`、`create_session()`、`engine.create_session()` 已透传并校验 `solution_id`。本次只需替换 HomePage 入口调用与导航。

## 三、提示词完整改动（D-01/D-02/D-03/D-05/D-07 — 需用户批准）

> ⚠️ 按用户规则，提示词改动需明确批准。以下为 `host/.../vibe-coding-v2/roles/default/AGENTS.md.j2` 的**完整目标内容**，请逐节审阅。

### 改动要点小结
- 「项目结构」节：工作区初始为空，`.code_templates/` 含可选模板。
- 新增「选择项目模板」节：硬写可用模板清单（当前 `basic-app`）+ cp 示例。
- 「可用端口」节：固定约定（前端 5000 / 后端 5001）；端口表升级为「容器端口 ↔ 用户访问地址」。
- 「前后端通信」节：删除「启动前要改 proxy」，改为「已配好指向 5001」。
- 「连通性自测」「把界面展示给用户」两节：自测用 `localhost:容器端口`；`blade ui` 用端口表里的用户访问地址。
- 「发布上线」节：原样保留。

### 目标全文（新 AGENTS.md.j2）

```jinja
# 应用开发 v2

工作区：`{{ workspace_dir }}`

## 项目结构

工作区初始是空的。`.code_templates/` 目录里预置了项目模板，请根据任务选一套复制到工作区根目录再开发；如果任务不匹配任何模板，也可以直接从空工作区开始。

## 选择项目模板

| 模板目录 | 适用场景 |
|---|---|
| `basic-app` | React + FastAPI 前后端 Web 应用，适合带界面的业务应用 |

复制示例（把选中的模板内容铺到工作区根目录）：

```bash
cp -R .code_templates/basic-app/. ./
```

开始任何任务前，先用 `tree -L 3 .`（tree 已安装）确认当前目录结构。

## 可用端口

你跑在一个沙盒容器里。你启动服务时必须绑定到「容器内端口」（host 必须用 `0.0.0.0`），用户则通过下表的「用户访问地址」访问。约定：**前端用 5000、后端用 5001**。

| 容器内端口 | 用户访问地址 |
|---|---|
{% for p in sandbox.ports -%}
| {{ p.container_port }} | {{ p.access_url }} |
{% endfor %}

## 后台任务

- 起长进程用 background task 工具
- 前端示例：`cd frontend && npm install && npm run dev -- --port 5000 --host 0.0.0.0`
- 后端示例：`cd backend && pip install -r requirements.txt && python -m uvicorn app:app --port 5001 --host 0.0.0.0`
- 看进程：`ps -ef`；看端口：`lsof -i :5000-5004` 或 `ss -ltnp`
- 进程异常时直接 `kill` 后重起新进程

## 前后端通信

- **前端代码必须用相对路径**调后端（如 `fetch('/api/v1/...')` 或模板自带的 `requestJson('/api/...')`），**禁止**硬编码后端地址。浏览器在用户机器上、看不到容器内端口，硬编码必然连不上。
- 模板的 `frontend/vite.config.ts` 已经把 `/api`、`/socket.io` 等路径 proxy 到后端 `http://localhost:5001`，按约定启动即可，**无需修改**。

## 连通性自测

服务起好后，在容器内用 `localhost` + 容器内端口自测，确认进程真的在监听、接口能返回：

```bash
curl -i "http://localhost:5000/"        # 前端
curl -i "http://localhost:5001/api/..."  # 后端接口
```

## 把界面展示给用户

应用确实跑起来、自测通过后，用 `blade ui` 把它显示到用户界面右侧的预览区。地址用上面端口表里的「用户访问地址」：

```bash
# 把应用推到右侧预览
blade ui --url "<用户访问地址>"

# 把一段 HTML 文件作为卡片嵌入对话
blade ui --html ./report.html --title 报告
```

`--url` 默认放右侧预览，`--html` 默认嵌在对话里；需要时用 `--preview` / `--inline` 显式指定位置。只在应用确实就绪后再推，别把半成品展示给用户。

## 生命周期

容器 30 分钟无活动会自动回收，回收后所有进程消失。长时间任务或需要用户保持预览时，请提前说明。

## 发布上线

开发态预览会随容器在 30 分钟无活动后被回收。当应用开发完成、用户想要正式上线或长期访问/分享时，用发布功能把它部署成一个独立、长期运行的线上实例。

发布步骤：

1. 在工作区根目录写清单文件 `blade-app.yaml`：

   ```yaml
   name: 报销审批助手          # 必填，应用显示名（也是上线后的图标名）
   start: <启动命令>          # 必填，在发布容器内启动应用的命令
   port: 3000                # 必填，应用在容器内监听的端口
   icon: "📋"                # 可选，一个 emoji 作图标
   ```

2. 运行 `blade deploy` 发布（无需任何参数，会自动识别当前会话）。命令会输出应用的访问地址，请转告用户。

关于 `start` 命令：

- 应用必须监听 `0.0.0.0` 上的 `port`；不要用前端 dev server —— 前端要先构建产物（如 `npm run build`）再用生产方式提供服务。
- 发布容器只运行这一条 `start` 命令。若是前后端分离的应用，建议把前端构建成静态文件交给后端统一托管（单进程、单端口），`port` 填后端端口。
- 默认会把整个工作区（含已安装好的依赖）打包进发布容器，依赖无需重装；若只想发布部分文件，可在清单里加 `include`（glob 列表）收窄。

其他命令：

- `blade deploy status` — 查看当前会话应用的发布状态
- `blade undeploy` — 下线应用
- 再次运行 `blade deploy` 即更新线上版本（系统会先确认新版本可用，再替换旧版本，更新过程不中断旧应用）

用户也可以在「我发布的应用」页面查看和下线自己发布的所有应用。
```

## 四、接口与契约

本次**不新增 REST 路由、不新增 Socket.IO 事件**。涉及的契约：

- **session access host**：socket 连接握手 environ 检测，写入 session 运行时（每次连接刷新、不持久化）；`build_prompt` 时作为 `sandbox.ports[].access_url` 渲染进提示词。
- **`blade ui` stdout**：顶层 JSON 含 `_meta.ui`，字段 `resourceUri`/`resourceHTML`、`target`(`preview`|`inline`)、`height`、`title`，对齐 `host/_tool_ui_meta.py`。
- **发布排除**：`.code_templates` 加入 `app_publish.py` 强制排除列表，防止模板目录随用户应用被打包发布。

## 五、测试策略

- **后端**：从 socket 握手 environ 提取 access host 的单测（`X-Forwarded-Host` 优先、回退 `Host`/`Origin`、proto 决定 scheme、换连接刷新运行时）；端口表渲染 `access_url` 的快照测试。
- **init/run.sh**：模板铺进 `.code_templates/`、工作区根不被污染、`.agent/solution` staging 后路径可访问。
- **CLI**：`blade ui` 各参数组合生成的 stdout JSON 校验（`--url`→preview、`--html`→inline、flag 覆盖、互斥校验、文件读取与 200KB 上限）；加一条「stdout 能被 `extract_tool_ui_payload` 提取」的契约测试。
- **发布排除**：snapshot 不含 `.code_templates` 的单测。
- **行数检查**：新增 Python 文件控制在 1500 行内（CI 强制）。
- **Lint**：`uv run ruff check core/src/ host/src/ server/src/ tests/`（TUI 已移除）；`cd cli && make test`；前端 `pnpm lint` / `pnpm typecheck`。
- **前端**：入口改动后人工验证 react+fastapi 会话能创建、`blade ui --url` 能在右侧预览显示。

## 六、安全考虑

- `blade ui` 纯本地、不碰后端，无跨会话越权面。
- access host 来自请求 header，仅用于拼展示地址，不作鉴权依据。
- iframe 渲染沿用 `ResourceIframe` 既有 sandbox 策略，不在本次调整。
- `--html` 读取本地文件，限制工作区内 + 200KB 上限。

## 七、文件清单

**新增**：
- `cli/internal/cmd/ui.go`

**修改**：
- `coding_templates/`：删除 `electron-app/`；`basic-app/frontend/vite.config.ts`（端口 5000/5001）
- `host/.../vibe-coding-v2/roles/default/init/run.sh`（铺到 `.code_templates/`）
- `host/.../vibe-coding-v2/roles/default/AGENTS.md.j2`（第三节全文）
- `host/src/blade_agent/host/solutions/prompt_renderer.py`（`access_url` 注入端口项）
- `host/src/blade_agent/host/orchestrator/prompt.py`（端口项带 access host）
- `server/src/blade_agent/server/socketio_handlers.py`（connect/subscribe 取 host 写运行时）
- `cli/internal/cmd/root.go`（注册 `newUiCmd`）
- `server/src/blade_agent/services/app_publish.py`（`.code_templates` 加入强制排除）
- `web/apps/web/src/pages/HomePage.tsx`（入口切 V2）

## 八、关键决策对照

| 决策 | 设计落点 |
|---|---|
| D-01 多模板本地预置 | 模块 A：`.code_templates/` 机制 + 提示词硬写清单，删 electron，本次一套 react+fastapi，cpp 缓做 |
| D-02 端口固定约定 | 模块 B：模板改 5000/5001 + 提示词同步 |
| D-03 用户访问地址 | 模块 C：socket 连接握手检测 host → 写 session 运行时（换设备刷新）→ 渲染进端口表（完整 URL），不用 host.docker.internal、不存死 |
| D-04 右侧预览 | 模块 D：复用 `_meta.ui` `target:preview`，由 `blade ui --url` 触发 |
| D-05 CLI 控制 | 模块 D：`blade ui`（纯本地，输出 `_meta.ui` JSON），不自建 socket/REST |
| D-06 入口切 V2、V1 暂留 | 模块 E：`HomePage` 改创建 V2，V1 全部代码不动 |
| D-07 提示词同步且需批准 | 第三节给出全文，待用户批准 |

## 九、风险与 scope 控制（明确不做）

- ❌ 不实现远程模板下载（D-01 明确本地预置）。
- ❌ 不删除任何 V1 代码（保留 basic-app 目录名也是为不破坏 V1）。
- ❌ 不做 cpp 模板与沙盒镜像 C++ 工具链（后续单独 PR）。
- ❌ 不顺手修 `PublishService.public_host` 占位问题。
- ❌ 不新增 socket 事件 / REST 路由 / 前端预览组件（复用 `_meta.ui`）。
- ❌ 不用环境变量 / `host.docker.internal` 传访问地址（改后端自动检测）。
- ❌ 不做「隐藏预览」命令。
