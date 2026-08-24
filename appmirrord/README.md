# blade-appmirrord — 沙盒内通用 GUI 软件镜像服务

把沙盒里任意可执行文件（不只是 Chrome）的画面镜像出去供人工围观/接管；agent
侧靠同目录下的 `computer` CLI 直接对虚拟屏幕做像素级操作。跟 `browserd` 平级：
`browserd` 专服务 Chrome（CDP 协议），`appmirrord` 服务"任意软件"，两条通道
完全独立、互不依赖。

**这个目录实现 WP1（懒启动 + 幂等 spawn + 状态查询 + `computer` CLI）与
WP2/WP3 里补齐的 Xvnc→websockify→noVNC 推流（`/stream`）。** 沙盒容器创建
流程接入（`_docker_appmirrord.py`）、内置 Skill（`builtin-skills/app-mirror`）、
前端查看器（`AppMirrorViewer.tsx`）在仓库其它目录，一并随 WP2/WP3 交付；
`computer` CLI 无条件随沙盒注入，不需要任何配置开关。完整背景见
`docs/specs/260721-generic-gui-app-mirror/{analysis.html,requirements.md,design.md,tasks.md,requirements-wp2-wp3.md,design-wp2-wp3.md,tasks-wp2-wp3.md}`。

**要接入一个具体的 GUI 软件（GPU 直通、通用应用挂载怎么配、配在哪）见
`docs/specs/260721-generic-gui-app-mirror/deployment.html`**——这份 README 只讲
`appmirrord`/`computer` 这两个二进制自己的接口和环境变量。

真实沙盒容器 + 真实 GUI 目标进程的端到端联调已通过（2026-08-16，见
`tasks-wp2-wp3.md` 任务 9）——这个仓库目录本身仍不含任何具体软件的默认配置，
`extra_app_mounts` 只是通用挂载参数，接入哪个软件、要不要接入，由部署方决定。

## 构建与分发

```bash
make build-all   # CGO_ENABLED=0 Linux 静态二进制 → dist/blade-appmirrord, dist/computer
```

与 `cli/dist/blade`、`browserd/dist/blade-browserd` 同机制：产物进后端镜像，
沙盒创建时由后端注入并启动；`computer` 额外需要进沙盒 `PATH`，供 agent 直接
在 bash 里敲 `computer ...`。

## 配置（环境变量，均有默认值）

daemon 侧（`appmirrord` 进程）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `APPMIRRORD_ADDR` | `:9224` | HTTP 监听地址 |
| `APPMIRRORD_IDLE_TIMEOUT` | `10m` | 无 launch/status 调用超过此时长后回收虚拟屏幕与目标应用；`0` 关闭 |
| `APPMIRRORD_APP_ROOT` | `/opt/apps` | `exec` 必须落在这个目录内，防止任意宿主机路径执行任意二进制 |
| `APPMIRRORD_TOKEN_FILE` | `/tmp/blade-appmirrord.token` | 非 loopback 请求鉴权 token 落盘路径 |
| `APPMIRRORD_DISPLAY_NUM` | `99` | 虚拟屏幕 X display 号（`:99`） |
| `APPMIRRORD_XVNC_BIN` | `Xtigervnc` | Xvnc 可执行文件名/路径 |
| `APPMIRRORD_XDOTOOL_BIN` | `xdotool` | 窗口撑满用的 xdotool 路径（daemon 侧，独立于 CLI 侧的同名配置） |
| `APPMIRRORD_X11_SOCKET_DIR` | `/tmp/.X11-unix` | X11 unix socket 目录，一般不需要覆盖，供测试用桩 Xvnc 时重定向 |
| `APPMIRRORD_WEBSOCKIFY_BIN` | `websockify` | websockify 可执行文件名/路径 |
| `APPMIRRORD_WEBSOCKIFY_PORT` | `6080` | websockify 监听端口，仅容器内 loopback，不对外发布 |

CLI 侧（`computer` 进程，每次调用都是新进程）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `BLADE_APPMIRRORD` | `http://127.0.0.1:9224` | appmirrord 内部地址 |
| `BLADE_SESSION_ID` | 空 | 会话隔离；无该变量时退化为固定缓存路径，方便手动调试 |
| `BLADE_COMPUTER_CACHE` | `/tmp/blade-computer-cli<会话后缀>.json` | 显式覆盖缓存文件路径（一般不需要） |
| `APPMIRRORD_XDOTOOL_BIN` | `xdotool` | 交互动词用的 xdotool 路径 |
| `APPMIRRORD_IMPORT_BIN` | `import` | `screenshot` 用的 ImageMagick import 路径 |

## 接口

REST 响应统一 `{"data": ...}` / `{"error": {"message": ...}}`，跟 `browserd`
一致。

```
GET  /health                  存活检查（公开）
POST /internal/launch         {exec, args[], width, height} → 懒启动虚拟屏幕 + 幂等 spawn 目标进程 → {display, width, height}（内部）
GET  /internal/status         查看当前目标 {running, exec, args, display, width, height}（内部）
GET  /stream                  WS，反向代理到本地 websockify，供人工围观/接管（公开）
```

`/internal/*` **不对外发布**，只服务同容器内的 `computer` CLI，不写成文档化
契约给 Solution 代码或任何 Python 层直接调用——appmirrord 除 `computer` CLI
外只认这一个额外调用方的入口是 `/stream`，理由见 `design.md` 第 3-4 节
（v1.6 对早期草稿"Solution 直接调 `/launch`"的修正）与 `design-wp2-wp3.md`
第 2.2 节（`/stream` 是纯只读像素流转发，不触发 launch 语义，因此单独放行）。

`launch` 的幂等/冲突策略：同一 `exec`/`args` 重复调用直接复用已有目标；不同
`exec`/`args` 但已有目标在运行时拒绝（409），提示先处理旧目标——不静默杀掉
用户可能还在用的进程。

`/stream` 在没有目标在运行时拒绝连接（409），懒启动 websockify（若未运行），
反向代理到本地 websockify 的 WS 端口，双向纯字节转发、不解析 RFB 协议内容。

## CLI 用法

```bash
computer launch --exec /opt/apps/afsim/bin/warlock -- scenario.txt   # 不传 --width/--height 时默认 1920x1080
computer status
computer screenshot -o /tmp/shot.png
computer click --x 500 --y 300
computer type --text "hello"
computer key ctrl+s
computer scroll --dy 120
computer drag --from-x 10 --from-y 10 --to-x 200 --to-y 200
computer wait 1.5
```

交互动词直连 X11 display（xdotool/import），不经过 appmirrord 转发——跟
`chrome-cli` 直连 CDP 做实际操作是同一个道理，appmirrord 只管生命周期（懒
启动/幂等 spawn/资源回收）。首次调用交互动词时，如果本会话已经 `launch`
过目标但 appmirrord 侧当前不在运行（比如被空闲回收），会用缓存的
`exec`/`args` 自动唤醒；如果本会话从未 `launch` 过任何目标，直接报错引导
先调用 `launch`，不凭空发明 `exec`/`args`。

## 与人工 VNC 围观/接管共存

appmirrord 只有一块共享虚拟屏幕，没有 `browserd` 标签页那层天然隔离。人工
通过 noVNC（WP1 既有范围，不在这个目录里）和 `computer` CLI 通过 xdotool
都是对同一 X11 display 的独立输入源，系统不引入互斥锁——这比 `browserd`
更容易出现真实抖动（人和 agent 同时点同一控件），是已知且当前版本接受的
限制，不是"架构上已解决"。每个交互动词成功后都建议 agent 用 `screenshot`
确认结果。

## 与其他自动化通道的边界

- 跟 `chrome-cli`/`browserd`：appmirrord 服务"任意可执行文件"，browserd
  专服务 Chrome（CDP 协议）；两条通道完全独立，互不依赖。
- 跟软件专属无头 API（如 AFSIM WP5）：`computer` CLI 是"没有专属无头 API
  的软件"的兜底像素级操作手段，不取代、不要求已有无头 API 的软件也接入这
  条通道。哪个软件用哪条路径，取决于该软件是否已有专属 API，不是二选一
  竞争关系。

## 安全边界

- `exec` 路径必须落在 `APPMIRRORD_APP_ROOT` 内（默认 `/opt/apps`），拒绝
  任意宿主机路径，见 `app.go` 的 `validateExec`。
- loopback 免鉴权、非 loopback 需 token，边界照抄 `browserd/auth.go`——
  appmirrord 与 browserd 的 Chrome 同处一个沙盒容器网络命名空间，镜像页面
  里的不可信网页同样能摸到这个端口。
- 不新增审批网关：像素级输入能力意味着 agent 理论上能操作虚拟屏幕上出现
  的任何内容，这与项目 Agent-native 设计原则一致；需要限制敏感操作应该在
  提示词/Skill 层面约束，不在 CLI 层加白名单。
