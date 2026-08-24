# 技术设计 — appmirrord 沙盒接入与前端查看器（WP2 + WP3）

## 0. 与 WP1 的接续：补齐 Xvnc→websockify→noVNC 推流

`analysis.html` 把"Xvnc→websockify→noVNC 人工围观链路"归为 WP1 既有范围，但 WP1 实际交付（`requirements.md`/`design.md`/`tasks.md`）只做了"启动/状态查询能力 + `computer` CLI"，推流链路一行代码都没有（已在实现前 grep 确认）。本设计把它补上，放在这里而不是单独立项，是因为它是 WP3 前端查看器能工作的前置条件，逻辑上属于同一次交付。

## 1. 架构概览

```mermaid
flowchart TB
    subgraph Sandbox["沙盒容器（每用户持久，default 类型）"]
        AM["appmirrord :9224<br/>(loopback 免鉴权 / 非 loopback 需 token，WP1 已实现)"]
        CLI["computer CLI<br/>(agent 通过 bash 调用)"]
        XV["Xvnc (Xtigervnc)"]
        WSY["websockify<br/>(仅 loopback，本次新增)"]
        APP["目标应用进程<br/>(如 Warlock，示例/验证场景)"]
        CLI -- "launch/status (内部, 不对外)" --> AM
        CLI -- "click/type/screenshot 等，直连 X11" --> XV
        AM -- "ensureXvnc + 幂等 spawn" --> XV
        AM -- "懒启动" --> WSY
        WSY -- "RFB" --> XV
        AM -- "反向代理 GET /stream (WS，本次新增)" --> WSY
        XV --> APP
    end

    subgraph Backend["blade-agent 后端"]
        Route["session_app_mirror.py<br/>(本次新增，镜像 session_browser.py)"]
    end

    subgraph Frontend["前端"]
        Detect["isAgentComputerToolCall<br/>(消息流里扫 computer 命令，本次新增)"]
        Tab["「电脑镜像」标签页<br/>(动态出现)"]
        Viewer["AppMirrorViewer.tsx<br/>(noVNC 封装，本次新增)"]
        Detect -->|命中| Tab
        Tab -->|点开| Viewer
    end

    Human["人工（浏览器）"] -- "鼠标/键盘" --> Viewer
    Viewer -- "WebSocket" --> Route
    Route -- "反向代理 (发布端口 + token，同 browserd 模式)" --> AM
```

调用链摘要：computer CLI 的懒启动/交互仍然是 WP1 已实现、本次不改的部分；新增的是"人怎么看到画面"这条链——`appmirrord` 内部起 `websockify` 把 Xvnc 的 RFB 转成 WS，自己反代出一个公开的 `/stream`，后端照抄 `session_browser.py` 的模式把这个 WS 转发给前端，前端用消息流侦测决定要不要显示标签页。

## 2. appmirrord 新增能力（Go，`appmirrord/` 目录内）

### 2.1 `websockify.go`：懒启动 websockify

```go
var websockifyBin = envOr("APPMIRRORD_WEBSOCKIFY_BIN", "websockify")
var websockifyPort = envOr("APPMIRRORD_WEBSOCKIFY_PORT", "6080") // 仅 loopback 监听，不发布

func ensureWebsockify(rfbPort int) error
```

跟 `ensureXvnc`同构：懒启动，已运行则跳过；`websockify --unix-target=false 127.0.0.1:<websockifyPort> 127.0.0.1:<rfbPort>`（TCP 目标，不用 unix socket，保持跟 Xvnc 默认监听方式一致）。RFB 端口取 `5900 + displayNum`（TigerVNC 默认换算，`APPMIRRORD_DISPLAY_NUM=99` → `5999`），不新增环境变量表达它——从 `displayNum` 直接算，这是 TigerVNC 的既定规则不是我们的配置项。

### 2.2 `stream.go`：`GET /stream` 反向代理

新增一个公开路由（跟 `/health` 同级，不在 `/internal/*` 下——`/internal/*` 的限制是"不给 launch 语义开第二个调用方"，`/stream` 是纯只读像素流转发，不触发任何 launch/spawn 行为，不违反 WP1 design.md 第 3-4 节的边界，只是把只读观看单独放行）：

```go
mux.HandleFunc("GET /stream", handleStream) // 升级为 WS，反向代理到 websockify
```

`handleStream` 内部：确认目标已经 launch 过（`current != nil`，否则返回 4404 关闭连接并给出提示），`ensureWebsockify` 懒启动，然后用 `gorilla/websocket` 建立客户端连接到本地 websockify 端口，双向转发字节帧（不解析协议，纯管道，同 `session_browser.py` 的 `_pump`/`_passthrough` 思路）。新增依赖 `github.com/gorilla/websocket`（`browserd` 已经在用，非新依赖类型）。

### 2.3 端口发布

`main.go` 的 `addr` (`:9224`) 就是对外发布的唯一端口——沿用 WP1 已实现的 `requireAuth`（loopback 免鉴权、非 loopback 需 token）。不新增端口。

## 3. 后端（Python，`host/src/blade_agent/host/sandbox/`）

### 3.1 新增 `_docker_appmirrord.py`

结构上 1:1 照抄 `_docker_browserd.py`，改动点：

| `_docker_browserd.py` | `_docker_appmirrord.py`（新增） |
|---|---|
| `BROWSERD_PORT = 9223` | `APPMIRRORD_PORT = 9224` |
| `_ensure_browserd`：受 `browser_mirror_enabled` 开关控制 | `_ensure_appmirrord`：**无条件执行，不判断任何开关**（需求 2） |
| 注入 `blade-browserd` + `chrome` CLI | 注入 `blade-appmirrord` + `computer` CLI（`put_archive` 到 `/usr/local/bin`，同机制） |
| `browserd_port_file`/`browserd_token_file` | `appmirrord_port_file`/`appmirrord_token_file`（同样的宿主侧落盘约定、同样按 `user-<id>` 优先） |
| `_publish_browserd_host_port` | `_publish_appmirrord_host_port`：发布 `APPMIRRORD_PORT` 的宿主映射 |
| `_publish_browserd_token` | `_publish_appmirrord_token`：读 `APPMIRRORD_TOKEN_FILE` 落盘 |
| `_start_browserd_process` | `_start_appmirrord_process`：nohup 后台起，幂等（`curl /health` 探活再决定要不要起） |

`DockerAppmirrordMixin._ensure_appmirrord` 在 `docker_container_create.py` 的 `_create_container` 里紧跟 `await self._ensure_browserd(...)` 之后**无条件**调用，不做 `if getattr(self._config, ...)` 判断——这是本次与 `_ensure_browserd` 唯一的结构性差异，其余全部照抄。

`_ensure_appmirrord_alive` 同样照抄 `_ensure_browserd_alive` 的 TTL 缓存探活+ self-heal 模式，接入持久沙盒复用的快路径（即 `_ensure_browserd_alive`当前被调用的那个位置，同一个钩子加一行）。

### 3.2 `docker_container_create.py` 改动

`_create_container` 新增可选参数（构造时存为 `self._extra_app_mounts`，对齐 `self._skills_root` 的既有先例，不在方法签名里现传）：

```python
extra_app_mounts: Sequence[tuple[str, str]] = ()  # [(host_path, container_path), ...]
```

在组装 `volumes` 字典时（`skills_root` 那段逻辑之后）追加：

```python
for host_path, container_path in self._extra_app_mounts:
    resolved = docker_module.safe_resolve_dir(Path(host_path), f"extra_app_mount:{container_path}")
    # 复用既有 safe_resolve_dir 的存在性校验；与其它挂载点路径冲突时 Docker 自己会在 containers.run 报错，
    # 转成 SandboxCreateError 即可，不需要额外写冲突检测。
    volumes[str(resolved)] = {"bind": container_path, "mode": "ro"}
```

未提供时 `self._extra_app_mounts` 默认空元组，循环不执行，行为与现状完全一致（需求 3.2）。

### 3.3 新增 `server/src/blade_agent/server/routes/session_app_mirror.py`

结构照抄 `session_browser.py`：

```
GET       /api/sessions/{session_id}/app-mirror/health     passthrough → appmirrord GET /health
WEBSOCKET /api/sessions/{session_id}/app-mirror/stream      passthrough → appmirrord GET /stream
```

`_appmirrord_base(engine, session_id, user_id)` 对齐 `_browser_base`：读 `appmirrord_port_file`/`appmirrord_token_file`（按 user 优先），拼出 `http://<host>:<port>`，非 loopback 请求带 `X-Appmirrord-Token`。**不代理 `/internal/*`**——那两个接口保持 WP1 设计的"只服务同容器内 computer CLI"边界，后端不越过这条线（呼应 WP1 design.md 第 3-4 节，本次没有修改这条边界，只是新增了一条不经过它的只读推流路径）。

## 4. 内置 Skill：`builtin-skills/app-mirror/SKILL.md`

跟 `builtin-skills/browser/SKILL.md` 同目录层级，`blade_builtin: true`，**不带 `blade_requires_config`**（需求 1.2：无条件可用）。内容大纲：

- 何时用：需要操作一个"已经挂载在沙盒里、没有专属无头 API"的可执行文件时；对齐 WP1 requirements.md 需求 7 的边界——如果目标软件已有专属无头 API（如未来的 AFSIM WP5），优先用那条路径，这只是兜底手段。
- 命令一览：直接复用 WP1 `appmirrord/README.md` 里的 CLI 用法表。
- 用法示例：`computer launch --exec <path> -- <args>` → `computer screenshot` 确认 → `computer click/type/...`。
- 强调：不确定目标文件是否已挂载时，`launch` 会直接报错说明路径不存在，不需要 agent 自己先探测。
- 不提 AFSIM 专属内容（需求 6.3）——用一个不指名的通用示例（如 "一个 GUI 工具"）即可。

## 5. 前端（`web/apps/web/src/agent` + `web/packages/agent-react`）

### 5.1 消息流侦测：`isAgentComputerToolCall`

镜像 `agent-browser-command.ts`，新建 `agent-computer-command.ts`，两处（`apps/web/src/agent/lib/` 与 `packages/agent-react`）保持同名同签名（对齐 CLAUDE.md 的判定逻辑不许各写一份的规则）：

```ts
const COMPUTER_COMMAND_PATTERN = /(?:^|[\n;&|(]\s*)computer\s+launch\s/
export function isAgentComputerCommand(command: string): boolean {
  return COMPUTER_COMMAND_PATTERN.test(command)
}
export function isAgentComputerToolCall(argumentsJson: string | null | undefined): boolean { /* 同 isAgentBrowserToolCall 结构 */ }
```

只认 `computer launch`（不认 `status`/`screenshot` 等）——标签页出现的判据是"agent 启动过一个目标"，不是"agent 调用过任意 computer 子命令"，避免 `computer status`（纯查询）误触发标签页出现。

### 5.2 `RightPanel.tsx` 接入

镜像 `hasBrowserMirror`/`agentUsedBrowser`/`BrowserMirror` 那一组逻辑，新增：

```ts
const [agentUsedComputerMirror, setAgentUsedComputerMirror] = useState(false)
useEffect(() => { setAgentUsedComputerMirror(false) }, [activeSessionId])
useEffect(() => {
  if (agentUsedComputerMirror) return
  const used = messages.some((m) => m.tool_calls?.some((tc) => isAgentComputerToolCall(tc.arguments)))
  if (used) setAgentUsedComputerMirror(true)
}, [agentUsedComputerMirror, messages])
```

标签页出现条件是 `activeSessionId && agentUsedComputerMirror`——**不需要**`hasBrowserMirror`那种"探测 health 判断功能是否开启"的前置查询，因为 WP2 已经无条件注入，没有"功能关没关"这一层要判断了（需求 4.1 的"动态出现"单纯由"用过没用过"驱动）。标签文案如"电脑镜像"或类似，避免与"浏览器"混淆。

`event-bridge.ts` 里跟 `isAgentBrowserToolCall` 并列的自动切标签逻辑，同样加一条 `isAgentComputerToolCall` 分支，切到新标签（对齐"agent 真的开始操作时自动带用户看过去"的既有体验）。

### 5.3 `AppMirrorViewer.tsx`

镜像 `BrowserMirror.tsx` 的挂载方式（`lazyNamed` 懒加载、`key={activeSessionId}` 随会话重建），内部换成 noVNC 客户端：

- 依赖：`@novnc/novnc`（npm 包，构建时打进前端 bundle，不是运行时拉 CDN——对齐仓库"禁止外部 CDN"规则与 `tailwindcss.js` 本地打包的既有先例）。
- 连接地址：`wss://<host>/api/sessions/<id>/app-mirror/stream`（走 3.3 新增的后端 WS 代理）。
- 输入：noVNC 默认支持鼠标/键盘转发（RFB 协议原生双向），不需要额外实现——对齐 WP1 design.md 第 8 节"人工与 agent 双路输入并发、不加锁"的结论，这里只是把 noVNC 现成的输入通道接上，不新增协调逻辑。
- 无画面/连接失败态：参考 `BrowserMirror.tsx` 对"Chrome 还没画面"的既有降级展示模式（复用同一套空状态 UI 组件，不新发明一套）。

## 6. 安全考虑

- `/stream` 是新增的公开只读端点，但"公开"仅指不在 `/internal/*` 下——鉴权仍然是 WP1 的 loopback/token 边界，后端代理走 token，前端到后端走既有会话鉴权（`get_current_user_id` + session 归属校验，同 `session_browser.py` 现状），不新增鉴权面。
- `extra_app_mounts` 全部只读挂载，不校验"谁能挂什么"（需求 3.4 明确不做），但挂载路径本身的存在性/合法性校验复用 `safe_resolve_dir`，防止传入非法路径导致容器创建过程异常。
- websockify 只监听容器内 loopback（`APPMIRRORD_WEBSOCKIFY_PORT` 不对外发布），不新增攻击面。

## 7. 测试策略

- Go 侧：`ensureWebsockify`/`handleStream` 用桩 websockify（记录调用参数的假二进制，同 WP1 `app_test.go`/`e2e_test.go` 的桩程序模式）做单测；真实 RFB→WS 联调需要装了完整 TigerVNC 桌面协议栈的沙盒容器，这台开发机没有（WP1 的 tasks.md 已有先例），已在真实沙盒容器里手工验证通过（见 `tasks-wp2-wp3.md` 任务 9）。
- Python 侧：`_docker_appmirrord.py` 参考 `tests/test_browserd_ensure.py`/`test_browserd_profile.py` 的测试风格，覆盖幂等启动、无条件注入（不受任何开关影响）、`extra_app_mounts` 为空时行为不变、非空时正确落进 `volumes`。
- 前端：`agent-computer-command.test.ts` 镜像 `agent-browser-command.test.ts` 的用例结构；`RightPanel.tsx` 的标签页出现逻辑补一条测试（历史消息含 `computer launch` 调用 → 标签页应该出现，覆盖"流式与历史必须产生相同结果"这条硬约束）。
