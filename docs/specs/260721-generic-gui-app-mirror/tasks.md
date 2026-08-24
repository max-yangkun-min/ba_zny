# 实施计划 — appmirrord computer CLI

> 前提：appmirrord 服务本体（`ensureXvnc` 懒启动、窗口管理、Xvnc→websockify→noVNC 人工围观链路）是 `analysis.html` WP1 既有范围，本计划只覆盖新增的"启动/状态查询能力（CLI 专用，不对外发布为公开接口）"与 `computer` CLI 这一增量，两者需要在同一个 WP1 迭代里一起交付才能联调。

- [x] 1. appmirrord：供 CLI 使用的启动 / 状态查询能力（内部实现，不对外发布）
  - 入参 `{exec, args[]}`；懒启动 Xvnc（若未运行）+ 幂等 spawn 目标进程（同 `exec`/`args` 重复调用不重复拉起）
  - 不同 `exec`/`args` 在已有目标运行时的处理：拒绝并返回明确错误（提示先处理旧目标），不静默杀掉旧进程
  - 返回 `{display, width, height}`；状态查询返回同结构供 CLI 校验缓存是否过期
  - `exec` 路径校验落在允许挂载的应用目录内，拒绝任意宿主机路径
  - 具体走本地 HTTP 还是 unix socket 属于实现阶段内部选型，不写成对外文档化的接口——已实现为 loopback 免鉴权、非 loopback 需 token 的本地 HTTP（照抄 `browserd/auth.go` 边界）
  - _需求：1, 2_

- [x] 2. computer CLI：项目骨架与 `launch`/`status` 子命令
  - 新增 Go 二进制（`appmirrord/cmd/computer`），随 appmirrord Makefile 交叉编译注入沙盒镜像
  - `computer launch --exec <path> [-- ARG...]`：请求 appmirrord 懒启动+幂等 spawn，写入本地缓存（按 `BLADE_SESSION_ID` 区分路径）
  - `computer status`：查询 appmirrord 当前状态并展示目标/分辨率，用于调试
  - 无 `BLADE_SESSION_ID` 时退化为固定缓存路径，不报错拒绝
  - Solution 定制工具函数（如 AFSIM 的 `launch_display()`）一律 shell out 到本命令，不直接调用 appmirrord 的内部通信层
  - _需求：1, 2, 6_

- [x] 3. computer CLI：交互动词（直连 X11 display，不经 appmirrord 转发）
  - `screenshot [-o path]`：`import -window root -display :xx` 截图落盘，输出中带分辨率信息
  - `click --x --y [--button] [--double]`：`xdotool` 鼠标事件；坐标越界本地校验拒绝，不发送
  - `type --text`、`key <key>`：`xdotool type`/`key`
  - `scroll --dx --dy`、`drag --from-x --from-y --to-x --to-y`：`xdotool` 对应命令
  - `wait <秒数>`：本地 sleep，上限 30 秒（对齐 `blade browser wait`）
  - 本会话缓存中没有任何 `launch` 过的目标时，交互动词直接报错并引导先调用 `launch`（对齐 `blade browser` 的 `no_bound_tab` 错误提示模式）
  - 每个动作的成功输出都提示"用 `screenshot` 确认结果"
  - _需求：1, 3, 4_

- [x] 4. 测试（本地可测部分）
  - appmirrord 启动能力的幂等性与冲突拒绝的单元测试
  - CLI 越界坐标校验、无缓存目标报错的单元测试（表驱动）
  - 会话隔离：不同 `BLADE_SESSION_ID` 计算出互不覆盖的缓存路径与文件内容
  - 端到端冒烟验证：起真实 daemon + 真实 CLI 二进制，配合桩程序（满足"进程活着 + X11 socket 文件存在"契约的假 Xvnc，记录调用参数的假 xdotool/import）跑通 launch/幂等/冲突拒绝/全部交互动词
  - **未完成，需要真实沙盒镜像**：这台开发机没有 TigerVNC/xdotool/ImageMagick，"至少一次真实虚拟屏幕的手工验证：agent 走 computer CLI 操作、人工同时通过 noVNC 操作，确认两路输入都生效"这一项要等 WP1 的 Dockerfile/沙盒集成落地后才能补
  - _需求：3, 4, 6_

- [x] 5. 文档收尾（除 Skill 挂载外）
  - 更新 `analysis.html` WP1 描述，补充"CLI 专用启动/状态查询能力"与 `computer` CLI 范围（v1.6，不新增独立 WP 条目；不把内部通信写成公开接口文档）
  - 补充 `appmirrord/README.md`（对齐 `browserd/README.md` 的写法：构建分发、环境变量、内部通信边界、与其他自动化通道的边界）
  - **未完成，留给 WP1 落地时**：面向 agent 的使用规范收敛到内置 Skill——具体挂载方式（沿用 `browser` skill 的常驻模式，还是按需加载）依赖真实沙盒镜像集成的现状，现在写会是无依据的猜测，故意不提前做
  - _需求：2, 5, 7_
