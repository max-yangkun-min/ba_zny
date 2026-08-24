# 技术设计 — appmirrord computer CLI

## 1. 架构概览

`computer` CLI 是 agent 在沙盒 bash 里直接调用的瘦客户端，跟 `chrome-cli`（`/usr/local/bin/chrome`）同构：生命周期（启动/唤醒）交给 appmirrord 处理（怎么问 appmirrord 要，是 CLI 内部实现细节，见第 4 节，不对外暴露成接口），实际交互动作（点击/输入/截图）直接对着 appmirrord 管理的虚拟屏幕（X11 display）发送，不逐条经过 appmirrord 转发——这是抄 `chrome-cli` 的关键设计，它对 Chrome 的点击/截图也是直连 CDP，只有"预热"才找 browserd。

```mermaid
sequenceDiagram
    participant Agent as agent (bash)
    participant CLI as computer CLI
    participant Mirrord as appmirrord (Go daemon)
    participant X as Xvnc 虚拟屏幕 (X11 display)
    participant App as 目标应用进程 (如 Warlock)
    participant Human as 人工(noVNC 网页)

    Agent->>CLI: computer launch --exec ... --args ...
    CLI->>Mirrord: 内部请求：懒启动 + 幂等 spawn {exec,args}（实现细节，非公开接口）
    Mirrord->>X: ensureXvnc()（懒启动，已运行则跳过）
    Mirrord->>App: spawn（已运行且 exec/args 相同则跳过，幂等）
    Mirrord-->>CLI: {display, width, height}
    CLI->>CLI: 写本地缓存（按 BLADE_SESSION_ID）

    Agent->>CLI: computer screenshot
    CLI->>X: DISPLAY=:99 截图（如 import -window root）
    X-->>CLI: PNG
    CLI-->>Agent: 保存路径 + 分辨率信息

    Agent->>CLI: computer click --x 500 --y 300
    CLI->>X: DISPLAY=:99 xdotool mousemove+click（不经过 Mirrord）
    X-->>App: 鼠标事件送达应用窗口

    Human->>X: noVNC 页面手动操作（RFB 输入）
    Note over X: 人工输入与 agent 输入是<br/>同一虚拟屏幕的两路独立输入，<br/>互不加锁
```

## 2. 组件职责边界

| 组件 | 职责 | 不做什么 |
|---|---|---|
| **appmirrord**（既有规划，Go daemon） | `ensureXvnc` 懒启动虚拟屏幕；spawn/管理目标应用进程；窗口管理（resize 后撑满）；Xvnc→websockify→noVNC 的人工围观链路；会话隔离与空闲回收 | 不代理逐条点击/输入/截图请求；不对外暴露给 CLI 之外的调用方（见第 4 节） |
| **computer CLI**（本次新增，沙盒内注入） | 是 agent、Solution 定制工具函数、通用 Skill **唯一**的调用入口；把 `launch` 语义包成 agent 友好的命令；把交互动词（`click`/`type`/`key`/`scroll`/`drag`/`screenshot`/`wait`）直接转成对 X11 display 的操作；按会话缓存"当前目标"，减少重复往返 | 不做画面推流、不做人工输入通道（这是 noVNC 的职责）；不实现任何软件专属逻辑 |

这与 `chrome-cli`/`browserd` 的边界完全对应：browserd 管生命周期和 tab 归属，chrome-cli 直连 CDP 做实际操作；appmirrord 管生命周期和窗口/资源，computer CLI 直连 X11 display 做实际操作。

**Solution 的"定制化"不体现为另一条底层协议**：Solution 说到底就是一堆 Skill + 代码的组合，AFSIM Solution 的 `launch_display()` 这类工具函数只是把 `exec`/`args` 提前拼好、再 shell 出去调 `computer launch ...`——跟通用 Skill 里 agent 自己传参调用完全是同一个 CLI、同一条路径，区别只在"谁负责决定参数"，不应该让 Solution 代码另开一条直接打 appmirrord 内部接口的路。

## 3. 生命周期契约

仿照 `chrome-cli` README 里"Chrome 唯 browserd 拥有"的表述：

- **虚拟屏幕与目标进程唯 appmirrord 拥有**：computer CLI 任何时候都不直接 spawn 进程或起 Xvnc，只请求 appmirrord 去做（内部怎么请求见第 4 节），自己绝不越权拉起（避免多处拉起互踢）。
- **`launch` 是幂等的**：同一 `exec`/`args` 重复调用不产生第二份进程；这既服务"显式启动"（需求 2），也服务"交互动词首次自动唤醒"（需求 1）——两者内部都走同一条 CLI→appmirrord 请求，区别只是谁触发。
- **appmirrord 不对 CLI 之外的任何调用方开放**：不管是 agent 手敲、通用 Skill，还是 Solution 定制工具函数（如 `launch_display()`），一律只能通过 `computer launch` 这一个命令间接触达 appmirrord；没有第二条"绕过 CLI 直接打 appmirrord"的路。
- **没有零配置默认目标**：不同于 `chrome-cli`（Chrome 是唯一默认对象，预热不需要参数），appmirrord "没有一个默认要镜像的东西"（v1.5 结论）。所以交互动词的"自动唤醒"只能唤醒**本会话已经 `launch` 过的目标**，不能凭空发明 `exec`/`args`。若本会话缓存里没有任何目标，交互动词应直接报错并引导："先调用 `computer launch --exec <path> --args <...>`"——对齐 `blade browser` 系列命令 `no_bound_tab` 的错误提示模式，而不是假装能像 chrome-cli 一样零参数唤醒。

## 4. appmirrord ↔ computer CLI 内部通信（实现细节，非公开接口）

这一层只是 `computer` CLI 二进制内部"怎么问 appmirrord 要状态"的实现细节，**不是对外的公开接口**——不写成给 Solution 代码或任何 Python 层直接调用的 REST 契约，文档也不应该把它当成集成点来宣传。实现上大概率还是一次 localhost 请求（沿用 browserd `/health?ensure=1` 的懒启动惯例），具体走 HTTP 还是 unix socket属于 WP1 实现阶段自行决定的内部选型，不影响本设计文档描述的对外行为：

- CLI 需要能问 appmirrord："帮我懒启动 Xvnc + 幂等 spawn 这个 `exec`/`args`，告诉我 display/分辨率"（对应 `computer launch`）；
- CLI 需要能问 appmirrord："当前这个目标还活着吗，分辨率是多少"（对应 `computer status`，用于校验本地缓存是否过期）。

对外（agent、Solution 工具函数、通用 Skill）看到的**唯一**入口是 `computer` 命令本身；appmirrord 侧不需要、也不应该单独为这层通信写一份"REST API 文档"给外部消费。

## 5. CLI 命令与动作词表

命名参考 Anthropic `computer_20251124` 工具的动作词汇（详见调研结论），降低模型猜参数的成本；不追求逐字对齐，遇到项目已有惯例（如 `blade browser` 的 `--description` 展示意图）时优先复用项目惯例。

| CLI 子命令 | 对应 Anthropic 动作 | 说明 |
|---|---|---|
| `computer launch --exec <path> --args <...>` | — | 显式启动，幂等（需求 2） |
| `computer status` | — | 查看当前会话的目标/分辨率，调试用 |
| `computer screenshot [-o path]` | `screenshot` | 落盘 PNG，输出分辨率信息（对齐 `blade browser screenshot`） |
| `computer click --x <x> --y <y> [--button left\|right\|middle] [--double]` | `left_click`/`right_click`/`double_click` | 越界坐标本地校验拒绝 |
| `computer type --text <text>` | `type` | 输入到当前焦点控件 |
| `computer key <key>` | `key` | 单键或组合键（如 `ctrl+s`） |
| `computer scroll --dx <n> --dy <n>` | `scroll` | 当前光标位置滚动 |
| `computer drag --from-x --from-y --to-x --to-y` | `left_click_drag` | 按住拖动 |
| `computer wait <秒数>` | `wait` | 本地等待，上限对齐 `blade browser wait` 的 30 秒封顶 |

未纳入首版：`zoom`（局部高分辨率查看）、`hold_key`——等真实使用中出现需要再加，不预先实现用不到的动作（YAGNI）。

**寻址方式明确只用像素坐标，不参考 `blade browser` 的 ref（accessibility 树）寻址**：`blade browser` 的 ref 体验更好（不用换算坐标、不怕分辨率变化），但它依赖浏览器天然存在的 DOM/accessibility 树；Linux 桌面理论上有 AT-SPI2 无障碍框架可以扮演类似角色，但覆盖率因 GUI 工具包而异，且 appmirrord 的首个真实验证场景 AFSIM Warlock 是 Qt + OSG 渲染的 3D 地图视图，核心操作区域是画布渲染，AT-SPI 树里没有对应节点可引用——跟网页 `<canvas>` 场景一样，ref 寻址必然要退回坐标。为这个第一个真实用户实现 ref 寻址不会带来收益，还会引入按 GUI 工具包调试的软件专属逻辑，违反 v1.5"不写任何应用专属分支"的既定原则。若未来出现"目标软件恰好高质量支持 AT-SPI 且真的需要"的具体案例，再按需评估新增，不预先设计。

## 6. 技术选型

- **实现语言：Go**，作为 appmirrord 同仓库下的独立二进制（如 `appmirrord/cmd/computer`），随 appmirrord 一起走既有 Makefile 交叉编译流程注入沙盒镜像。不采用 `chrome-cli` 的 Python 方案——Python 是因为要复用沙盒预装的 Playwright 驱动 CDP，这里没有对应的 Python 专属依赖；xdotool/截图工具本身是外部二进制，任何语言 shell 出去都一样，Go 更贴合 appmirrord/主 `blade` CLI 的既有技术栈。
- **交互动作**：`xdotool`（通过 `DISPLAY=:xx xdotool ...` 直接对目标虚拟屏幕发送鼠标/键盘事件），跟 v1.5 里验证过的窗口管理方案共用同一套工具链。
- **截图**：`import -window root -display :xx`（ImageMagick，已用于早期兼容性验证）或等价的 X11 截图工具；不经过 RFB/websockify，直接读 X server。
- **不需要常驻 daemon**：`chrome-cli` 引入 unix socket daemon是为了摊薄 Playwright ~0.5s 的冷启动；`xdotool`/截图工具是原生二进制，单次调用开销在几十毫秒量级，没有对应的热连接需要保持，所以 computer CLI 可以是无状态的单次调用，只在本地留一个小缓存文件记录"当前目标 exec/args/display"，不需要复刻 chrome-cli 的 daemon 架构。

## 7. 会话隔离与缓存

- CLI 读取后端注入的 `BLADE_SESSION_ID`，缓存文件路径按会话区分（如 `/tmp/blade-computer-cli-<session>.json`），记录 `{exec, args, display, width, height}`。
- 无 `BLADE_SESSION_ID`（用户手动终端调试）时退化为固定缓存路径，方便技术团队调试，不报错拒绝。
- appmirrord 侧的进程/资源回收沿用 `browserd` 现有 `idleReaper` 模式：空闲超过阈值即回收虚拟屏幕与应用进程；下次 `launch` 秒级拉回。

## 8. 与人工 VNC 共存

**参照现有 `browserd` 的真实做法，不是理想化设计**：`browserd`/`BrowserMirror.tsx` 里人工接管（CDP `Input.dispatchMouseEvent`）和 agent 操作（Playwright）两路输入本来就是无条件并发注入到同一个 Chrome 页面，没有锁也没有排队；前端的"Agent 模式/人工模式"切换只是"面板跟哪个标签页走"的视觉开关（`BrowserMirror.tsx:135-139, 827-836`），不是输入仲裁。browserd 实际很少"打架"，是因为标签页天然分流——人和 agent 通常在看不同 tab，唯一的协调也只是纯视觉的：人工点击时把共享光标叠加层隐藏 1.5 秒，避免观看端看到两个光标叠在一起（`screencast.go:390-413`），跟防碰撞无关。

- **appmirrord 没有标签页这层天然隔离**：只有一块共享虚拟屏幕，人工通过 noVNC 的输入和 computer CLI 通过 xdotool 的输入都是对同一 X11 display 的独立输入源。系统不引入互斥锁——但也要如实承认，这比 browserd 更容易出现真实抖动（人和 agent 同时点同一个控件、互相打断拖拽），不是"架构上已经解决了协调问题"，只是延续了 browserd 一贯"不加锁"的做法。
- 每个交互动词的输出都应提示 agent"用 `screenshot` 确认结果"，对齐 `blade browser` 系列"已点击/已输入，用 read 或 screenshot 确认"的惯例，这是应对抖动/状态漂移的唯一手段，不是靠架构预防。
- 更精细的"人工/agent 输入意图仲裁"（互斥锁、忙时提示、动作排队）不在本次范围内，留给 WP1 落地后根据真实碰撞频率决定要不要加，不预先设计。

## 9. 测试策略

- **appmirrord 启动能力的幂等性**：同一 `exec`/`args` 重复调用不产生第二份进程；不同 `exec`/`args` 在已有目标运行时的行为（覆盖 or 拒绝，需在实现阶段与 AFSIM 等真实场景一起确认，暂定为拒绝并提示先处理旧目标，避免静默杀掉用户可能还在用的进程）。
- **CLI 越界坐标校验**：单元测试覆盖"坐标超出当前分辨率"直接本地拒绝，不发送越界事件。
- **会话隔离**：并发多会话场景下，缓存文件/进程互不串扰（可类比 `chrome-cli` 现有测试思路，用不同 `BLADE_SESSION_ID` 跑同一批命令）。
- **人工+agent 双路输入不冲突**：至少做一次手工验证（同真实 Warlock 或简单 X11 应用），确认两路输入都能送达，不需要引入自动化测试覆盖"锁"（因为设计上本就没有锁）。
- Go 单测覆盖 CLI 参数解析、错误提示文案（复用 `browser_test.go` 一类的表驱动测试风格）。

## 10. 安全考虑

- `launch` 的 `exec` 路径应校验落在允许挂载的应用目录内（如 `/opt/apps/...`），避免 agent 传入任意宿主机路径造成执行任意二进制的风险；具体校验规则跟随 appmirrord `/launch` 本身的实现（这属于 v1.5 既有范围，不是本次新增面）。
- computer CLI 不新增鉴权面：它运行在沙盒内、通过 localhost 访问 appmirrord，跟 `chrome-cli` 访问 `browserd` 的信任边界一致，不需要额外 token。
- 像素级输入能力意味着 agent 理论上能操作虚拟屏幕上出现的任何内容——这与项目 Agent-native 设计原则一致（把 agent 当可信但可能犯错的协作者），不因为"担心 agent 乱点"而引入额外审批网关；如果需要限制敏感操作，应该在提示词/Skill 层面约束，而不是在 CLI 层加白名单。

## 11. 对 v1.5 工作计划的更新

`analysis.html` 的 WP1（`appmirrord` 服务本体）范围扩展为同时交付"懒启动 + 幂等 spawn + 状态查询"这层内部能力（供 `computer` CLI 专用，不对外发布为公开接口）与本设计描述的 `computer` CLI 二进制；不新增独立工作包。原 WP1 描述"Go,虚拟显示器 + websockify 集成 + 通用窗口管理 + `/launch` REST"改为"… + 供 CLI 使用的启动/状态查询能力 + `computer` CLI"。AFSIM WP5（无头控制通道）不受影响，继续独立推进；`computer` CLI 是 AFSIM 之外"没有专属 API 的软件"的兜底能力，AFSIM 若已具备无头 API 则优先用 WP5，不强制接入 computer CLI。
