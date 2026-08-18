# 需求文档 — appmirrord computer CLI

## 简介

`analysis.html`（v1.5）已经把 appmirrord 定为"通用 GUI 软件镜像框架"，但明确划了一条边界：Xvnc/noVNC 这条通道只服务"人围观 + 人工接管"，agent 如果要操作软件应该走该软件专属的无头脚本/API（如 AFSIM 的 WP5），与镜像通道"完全独立、互不依赖"。

这条边界成立的前提是"agent 靠看截图算坐标点鼠标是低效、不可靠的操作方式"。但调研 Anthropic/OpenAI 的原生 computer-use 工具规范、以及项目现有 `chrome-cli`（沙盒内驱动 browserd 管理的共享 Chrome）和 `blade browser`（驱动用户本机浏览器插件）两套 CLI 后发现：

1. Claude、GPT 等主流模型对"截图 + 像素坐标点击/输入"这套动作词表本身就有专属训练，不是通用工具调用那么"低效不可靠"；
2. 项目已有的两套浏览器自动化 CLI 都证明了"把动作暴露成 agent 直接调用的 Bash CLI"是这个项目验证过的可行模式，且不依赖任何单一模型厂商的原生工具类型（原生工具类型是 Anthropic 专属，会破坏项目多 LLM 后端的抽象）；
3. `chrome-cli` 里"agent 不用感知 browserd 是否已经拉起 Chrome，第一条命令自动预热"这个体验，同样适用于 appmirrord 的虚拟屏幕 + 目标应用进程。

因此本文档新增一项能力：**appmirrord computer CLI** —— 一套跟 `chrome-cli` 同构的、agent 直接在 bash 里调用的通用像素级操作命令（screenshot/click/type/key/scroll/drag/wait），作为"没有专属无头 API 的软件"的兜底操作手段。它是对 v1.5 方案的**增量**，不改变、不替代已经规划好的软件专属无头 API 路径（如 AFSIM WP5）。

## 需求

### 需求 1 - 首次操作自动唤醒虚拟屏幕与目标进程

**用户故事：** 作为通过 computer CLI 操作被镜像软件的 agent，我想要第一条命令就能自动完成"虚拟屏幕 + 目标应用"的懒启动，以便不需要先手动调用单独的启动接口，体验与 `chrome-cli` 自动预热 browserd 一致。

#### 验收标准

1. 当会话内第一次调用 computer CLI 的任意交互动词（`screenshot`/`click`/`type`/`key`/`scroll`/`drag`/`wait`）时，如果目标应用尚未启动，那么 CLI 应该自动向 appmirrord 请求懒启动虚拟屏幕并拉起目标进程，无需 agent 显式调用启动命令。
2. 当虚拟屏幕与目标进程已经在运行时，如果再次调用 computer CLI 动词，那么 CLI 应该跳过重复启动，直接执行动作。
3. 若启动失败（可执行文件不存在、依赖缺失、进程启动后立即退出等），那么 CLI 应该返回可读的错误信息和排查建议，不应该让 agent 无差别重试。
4. 当自动唤醒正在进行时，如果又有新的动词命令到达，那么 CLI 应该等待唤醒完成后再执行，不应该并发触发多次启动。

### 需求 2 - 显式 launch 子命令，供 Solution 定制工具函数复用

**用户故事：** 作为编写 Solution 专属工具函数（如 AFSIM 的 `launch_display()`）的开发者，我想要一个可以指定 `exec`/`args` 的显式 CLI 启动子命令，以便工具函数内部直接调用 CLI 而不用自己拼 REST 请求或感知 appmirrord 的服务地址。

#### 验收标准

1. 当调用 `computer launch --exec <path> --args <...>` 时，系统应该把参数透传给 appmirrord 的启动能力，并确保虚拟屏幕分辨率与当前前端面板尺寸同步。
2. 如果目标可执行文件路径不存在或不可执行，那么 CLI 应该在本地或服务端校验失败时返回清晰错误，不产生僵尸进程。
3. 当同一 `exec`/`args` 已经在运行时，如果再次调用 `launch`，那么系统应该视为幂等操作，不重复拉起第二份进程。
4. 通用 Skill 路径（agent 自己传 `exec`/`args`）与 Solution 定制路径（工具函数内部固定好参数后调用同一命令）应该共用这一条 `launch` 子命令，不分裂成两套接口。
5. Solution 的"定制化"应该只体现在参数如何拼好、如何编排（Skill + 代码的组合），不应该表现为另开一条绕开 CLI、直接访问 appmirrord 内部通信层的路径——appmirrord 不对 CLI 之外的调用方开放。

### 需求 3 - 通用像素级交互动词集

**用户故事：** 作为需要操作没有专属 API 的桌面软件的 agent，我想要一套语义清晰、且动作命名参考 Anthropic computer-use 规范的 CLI 命令，以便凭借模型已具备的"看图点坐标"能力可靠操作任意软件界面。

#### 验收标准

1. 当调用 `computer screenshot` 时，系统应该截取当前虚拟屏幕画面并保存为本地 PNG 文件，输出中给出文件路径与坐标换算所需的分辨率信息（对齐 `blade browser screenshot` 的落盘 + 提示模式）。
2. 当调用 `computer click --x <x> --y <y>` 时，系统应该向虚拟屏幕对应像素坐标发送鼠标点击事件；应支持左键/右键/双击的等价选项。
3. 当调用 `computer type --text <text>` 时，系统应该把文本输入到当前有输入焦点的控件。
4. 当调用 `computer key <key>` 时，系统应该发送对应的键盘按键或组合键（如 `ctrl+s`）。
5. 当调用 `computer scroll --dy <n>` 时，系统应该在当前光标位置滚动指定像素量，正负表示方向。
6. 当调用 `computer drag --from-x --from-y --to-x --to-y` 时，系统应该模拟按住鼠标从起点拖动到终点。
7. 若某个动作携带的坐标超出虚拟屏幕当前分辨率范围，那么 CLI 应该在发送前本地校验并报错，不发送越界事件。
8. 子命令与参数命名应优先复用 Anthropic `computer` 工具规范里的动词/概念（`screenshot`/`click`/`type`/`key`/`scroll`/`drag`/`wait`），降低模型参数猜测成本；必要时可简化，但不发明生僻同义词。

### 需求 4 - 与人工 VNC 围观/接管共存

**用户故事：** 作为同一虚拟屏幕上可能同时存在人工接管与 agent 操作两种输入源的会话，我想要两者不互相加锁阻塞，同时清楚地知道"两路输入同时作用在同一窗口时可能产生抖动"是接受的已知限制，而不是被当成已解决的问题。

参考现有 `browserd`/`BrowserMirror.tsx` 的真实实现（而不是理想化描述）：人工接管与 agent 操作两路输入（分别经 CDP `Input.dispatchMouseEvent` 和 Playwright）本来就是无条件并发注入、没有锁也没有排队；前端的"Agent 模式/人工模式"切换只是"面板跟哪个标签页走"的视觉开关，不是输入仲裁。browserd 实际很少"打架"，靠的是标签页天然分流——人和 agent 通常在看不同 tab。**appmirrord 没有这层天然隔离**：只有一块共享虚拟屏幕，人和 agent 同时操作同一个窗口时会真实抖动（比如同时点同一个控件、互相打断拖拽），这一点比 browserd 更容易发生，需要如实承认，而不是复制一句"不引入锁"就当作解决了。

#### 验收标准

1. 当 agent 正在执行 computer CLI 动作的同时，如果用户通过 noVNC 页面手动操作，那么两路输入都应该真实生效在同一虚拟屏幕上（延续 browserd 的既有做法），系统不引入互斥锁或阻塞任一方。
2. 系统应该如实告知（在设计文档和面向 agent 的使用说明里）：不同于 browserd 有标签页分流降低碰撞概率，appmirrord 只有一块共享虚拟屏幕，人工与 agent 同时操作同一窗口/控件确实可能产生可见抖动，这是已知且当前版本接受的限制，不是"已被架构解决"。
3. 每次 computer CLI 的动作响应中，系统应该鼓励/提示 agent 动作后重新 `screenshot` 确认结果（对齐 `blade browser` 系列命令"已点击，用 read/screenshot 确认"惯例），而不是假设连续动作之间画面必然符合预期——这是应对抖动/状态漂移的唯一手段，不是靠架构预防。
4. 本需求不要求实现"人工输入与 agent 输入的意图仲裁机制"（如互斥锁、忙时提示、动作排队）；这是已知限制，留给 WP1 落地后根据真实碰撞频率决定要不要进一步处理，不在本次范围内预先设计。

### 需求 5 - 不绑定单一模型厂商，兼容项目现有多 LLM 后端

**用户故事：** 作为需要同时支持 OpenRouter/MiniMax/Qwen/Kimi 等多个 LLM 后端的平台，我想要 computer CLI 是一个普通的 Bash 工具调用，不依赖 Anthropic 专属的原生 `computer_use` 工具类型，以便所有受支持的模型都能调用同一套能力。

#### 验收标准

1. 当任意受支持的 LLM 后端在沙盒内执行 Bash 命令时，如果调用 `computer <动词>`，那么 CLI 应该正常工作，不要求该 LLM 提供商支持 Anthropic 的 `computer_use` 工具类型。
2. `host/llm/` 的 `LLMClient` 抽象层不应该为 Anthropic 声明特殊的 `computer_20251124` 原生工具类型，避免引入厂商专属分支。

### 需求 6 - 会话隔离与空闲资源回收

**用户故事：** 作为多用户共享沙盒基础设施的平台，我想要 appmirrord 的虚拟屏幕与被镜像进程按用户/会话维度隔离，并在空闲时自动回收，以避免资源泄漏和跨会话串扰。

#### 验收标准

1. 当会话空闲超过阈值时，系统应该按 `browserd` 现有 `idleReaper` 惯例自动回收虚拟屏幕与目标应用进程。
2. 当同一用户存在多个并发会话且都用到 appmirrord 时，各会话之间的"当前操作坐标/焦点状态"等 CLI 侧跨命令状态不应互相影响（对齐 `chrome-cli` 按 `BLADE_SESSION_ID` 拆分 daemon socket 的做法）。
3. 当 computer CLI 在没有 `BLADE_SESSION_ID`（用户手动在终端调试）的环境下运行时，系统应该退化为可用状态而不是报错拒绝，方便技术团队调试。

### 需求 7 - 与已规划的软件专属无头 API 互不替代

**用户故事：** 作为规划 AFSIM WP5 无头控制通道的开发者，我想要明确 computer CLI 不会取代或干扰已经决定的软件专属 API 路径，以便两者按软件是否具备编程接口各自独立演进。

#### 验收标准

1. 当某个软件已具备专属无头 API/脚本通道（如 AFSIM 的 WP5 规划）时，系统不应该要求该软件也必须接入 computer CLI 才算"完成 appmirrord 接入"。
2. 当某个软件既没有专属 API、又需要 agent 操作时，computer CLI 应该是唯一需要新增的通用能力，不需要为该软件单独写一条新的自动化通道。
