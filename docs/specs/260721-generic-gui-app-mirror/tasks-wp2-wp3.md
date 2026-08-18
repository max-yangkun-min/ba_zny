# 实施计划 — appmirrord 沙盒接入与前端查看器（WP2 + WP3）

> 前提：WP1（`appmirrord` 内部能力 + `computer` CLI）已实现并通过真实环境验证。本计划覆盖 `design-wp2-wp3.md` 描述的全部增量：补齐 Xvnc→websockify→noVNC 推流、沙盒接入、内置 Skill、前端查看器。

- [x] 1. appmirrord：补齐 websockify 懒启动 + `/stream` WS 反向代理
  - `websockify.go`：`ensureWebsockify(rfbPort int)`，懒启动、幂等，仅监听容器内 loopback
  - `stream.go`：新增 `GET /stream`（公开路由，不在 `/internal/*` 下），确认目标已 launch 过才建立代理，反向代理到本地 websockify WS 端口（`gorilla/websocket`，双向转发字节帧不解析协议）
  - 单测：桩 websockify（记录调用参数的假二进制）覆盖懒启动幂等性；`/stream` 在无目标时拒绝连接、有目标时正确建立代理（用桩 WS 服务器验证转发不丢字节）
  - _需求：5_

- [x] 2. `host/`：新增 `_docker_appmirrord.py`
  - 照抄 `_docker_browserd.py` 结构：`appmirrord_port_file`/`appmirrord_token_file`/`read_appmirrord_token`/`read_appmirrord_host_port`
  - `DockerAppmirrordMixin._ensure_appmirrord`：**无条件**注入 `blade-appmirrord` + `computer` 二进制（`put_archive` 到 `/usr/local/bin`）、发布宿主端口、后台启动、发布 token；不判断任何配置开关
  - `_ensure_appmirrord_alive`：TTL 缓存探活 + self-heal，接入持久沙盒复用的快路径（同 `_ensure_browserd_alive` 现有调用点）
  - 只为 `default` 类型沙盒执行（同 `_ensure_browserd` 现有限制）
  - _需求：2_

- [x] 3. `docker_container_create.py`：接入无条件注入 + `extra_app_mounts` 参数
  - `_create_container` 紧跟 `_ensure_browserd` 之后无条件调用 `_ensure_appmirrord`
  - 新增构造期参数 `extra_app_mounts: Sequence[tuple[str, str]] = ()`（对齐 `skills_root` 先例，存为 `self._extra_app_mounts`）
  - 组装 `volumes` 时追加只读挂载；为空时行为与现状完全一致；路径校验复用 `safe_resolve_dir`，失败时抛 `SandboxCreateError`
  - 不写入任何默认挂载配置、不出现任何 AFSIM 专属分支
  - _需求：2, 3, 6_

- [x] 4. `server/`：新增 `session_app_mirror.py`
  - `GET /api/sessions/{session_id}/app-mirror/health` → passthrough 到 appmirrord `GET /health`
  - `WEBSOCKET /api/sessions/{session_id}/app-mirror/stream` → passthrough 到 appmirrord `GET /stream`
  - `_appmirrord_base`：读 `appmirrord_port_file`/`appmirrord_token_file`（按 user 优先），拼地址、带 token
  - 不代理 `/internal/*`——保持 WP1 "只服务同容器内 computer CLI" 的边界
  - 会话归属校验：跟当前 `session_browser.py` 同等严格，非本人会话拒绝
  - _需求：5_

- [x] 5. `builtin-skills/app-mirror/SKILL.md`：内置 Skill
  - `blade_builtin: true`，不带 `blade_requires_config`（无条件可用）
  - 内容：何时用（没有专属无头 API 的软件）、命令一览（复用 WP1 `appmirrord/README.md` 的 CLI 用法表）、用法示例、"launch 报路径不存在就是没挂载"的排障提示
  - 不出现任何 AFSIM 专属内容，用不指名的通用示例
  - _需求：1, 6_

- [x] 6. 前端：消息流侦测 `isAgentComputerToolCall`
  - 新建 `agent-computer-command.ts`，`web/apps/web/src/agent/lib/` 与 `web/packages/agent-react` 两处同名同签名
  - 只认 `computer launch`（不认 `status`/`screenshot` 等只读子命令）
  - `event-bridge.ts` 加一条并列分支：命中时自动切到新标签页（对齐 `isAgentBrowserToolCall` 现有分支的做法）
  - 单测：镜像 `agent-browser-command.test.ts` 的用例结构（命令位置匹配、非命令位置误判、非 JSON 参数、`status`/`screenshot` 不触发）
  - _需求：4_

- [x] 7. 前端：`RightPanel.tsx` 标签页接入
  - 新增 `agentUsedComputerMirror` 状态，逻辑镜像 `agentUsedBrowser`（换会话重置、扫 `messages` 里的工具调用）
  - 标签页出现条件：`activeSessionId && agentUsedComputerMirror`——不加 `hasBrowserMirror` 式的 health 前置探测（无条件注入，没有"功能开没开"这层）
  - 补一条测试：历史消息（非流式加载）里含 `computer launch` 调用时标签页同样出现，覆盖"流式与历史必须产生相同结果"（`RightPanel.test.tsx`）
  - _需求：4_

- [x] 8. 前端：`AppMirrorViewer.tsx`
  - 引入 `@novnc/novnc`（npm 依赖，构建时打包，不走 CDN）
  - 镜像 `BrowserMirror.tsx` 的挂载方式（`lazyNamed`、`key={activeSessionId}`）
  - 连接 `wss://<host>/api/sessions/<id>/app-mirror/stream`；无画面/连接失败态复用 `BrowserMirror.tsx` 现有的空状态展示
  - 鼠标/键盘走 noVNC 默认的 RFB 双向输入，不新增协调逻辑
  - _需求：4, 5_

- [x] 9. 端到端联调（需要真实 Xvnc/websockify/noVNC 环境）
  - **后端/appmirrord 链路已用真实 `blade-sandbox:v0.0.29` 镜像 + AFSIM Warlock 实测通过**（2026-08-10）：手工复刻 `_docker_appmirrord.py` 的注入逻辑（`/usr/local/bin/blade-appmirrord`、`/usr/local/bin/computer`）+ `extra_app_mounts` 等价挂载（AFSIM 目录只读挂到 `/opt/apps/afsim`），`computer launch` 拉起 warlock → `computer click` 关闭对话框 → `computer screenshot` 两次截图确认真实渲染（Warlock 主界面完整渲染，logo/按钮/文案清晰）。过程中发现并修复了两类真实缺口：
    - `apt-packages.txt` 缺 `tigervnc-standalone-server`/`websockify`/`xdotool`（appmirrord 本身运行所需，不分具体软件）
    - 缺 8 个 xcb/X11 客户端库（`libqxcb.so` 加载所需，Qt/X11 桌面应用通用依赖，同样不分具体软件）——都已经补进 `docker/sandbox-images/default/apt-packages.txt`
  - **2026-08-16 补验**：前端 `AppMirrorViewer.tsx` 用真实会话验证通过——`computer launch --exec .../warlock.sh` 后"电脑镜像"标签页按预期出现并自动跳转，noVNC 画面正常渲染、持续推流。**人工/agent 双路输入并发这一条仍待专门验证**（今天只验证了 agent 单路操作），留给下次有真实 session 环境时补。
  - **2026-08-16 全链路验收**：用一个会话内自建的 AFSIM 验证 Solution（走 `solution_generate` 机制，不进本仓库）跑通了完整闭环——agent 写 WSF 想定 → `validate_scenario`（无头跑 `mission` 判定）→ 想定有效才 `launch_display`（`computer launch` 拉起 Warlock）→「电脑镜像」面板出现真实渲染画面（地图+平台图标+仿真时钟推进）。过程中额外发现并修复两个真实平台 bug：① `default_appmirrord_binary_path`（`_docker_helpers.py`）重建二进制失败时没有回退到旧二进制，导致 appmirrord 从沙盒里彻底消失，已补 `... or candidate` 兜底（同 `default_blade_cli_binary_path`/`default_browserd_binary_path` 既有模式）；② 持久容器端口重新映射后，宿主侧端口缓存文件未刷新，代理连到已失效端口——不是代码逻辑缺陷，是当时手工干预的残留状态，已在真实容器上验证清空重建后自愈正常。
  - _需求：2, 3, 4, 5_

- [x] 10. 文档收尾
  - `appmirrord/README.md` 补充 `GET /stream` 端点说明与 `websockify` 相关环境变量
  - 更新 `analysis.html` 工作计划表：WP2/WP3 状态从"—"更新为对应进展，不新增独立 WP 条目
  - `docs/specs/260721-generic-gui-app-mirror/` 目录下三份 requirements/design/tasks（WP1 与本次 WP2+WP3）保持独立文件，不合并覆盖
  - 新增 `deployment.html`：GPU 直通、`extra_app_mounts` 通用应用挂载怎么配、配在哪、跟软件自己运行依赖的边界——今天真实排障过程中发现这块之前完全没有面向部署方的文档
  - _需求：6_
