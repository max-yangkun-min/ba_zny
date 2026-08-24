# 通用 GUI 软件镜像框架调研文档

> 版本 v0.1（调研阶段，未评审）· 2026-07-21
> 触发：以 AFSIM（Warlock 交互式可视化）为具体案例，讨论"沙盒里能不能像镜像 Chrome
> 一样镜像任意 GUI 软件"，发现这不是 AFSIM 专属问题，是一个可以抽象成通用能力的方向。
> 范围：只讨论"人围观 GUI 软件画面"这一层——软件本身怎么装、怎么被 agent 控制
> （API/CLI/脚本），是另一件事，见「与 agent 控制通道的关系」一节。

---

## 1. 背景：现有 browserd 为什么不能直接照搬

blade-agent 现有的浏览器镜像（`browserd`，与本文档同仓库 `browserd/` 目录）走的是 **CDP
（Chrome DevTools Protocol）**：

```
browserd ── CDP ──> headless Chrome
   │  Page.startScreencast 拉画面帧（JPEG）
   │  Input.dispatchMouseEvent/dispatchKeyEvent 转发输入
   └─ WS 推给前端 BrowserMirror.tsx
```

CDP 是 **Chrome 私有协议**，`Page`/`Input`/`Target` 这些概念都是浏览器专属的，没法用来
控制/镜像一个跟浏览器毫无关系的桌面软件（比如 AFSIM 的 Warlock、LibreOffice、GIMP 等）。
这条链路从二进制到协议都是 Chrome 专属的，不具备泛化能力。

## 2. 触发案例：AFSIM Warlock

用户想在沙盒里跑 AFSIM（美国空军研究实验室的作战仿真框架），并且像围观 agent 操作
浏览器一样，实时看到 Warlock（AFSIM 的交互式可视化工具，展示地图、平台、导弹轨迹等）
的画面。已确认/待确认的事实：

| 事项 | 状态 | 依据 |
|---|---|---|
| AFSIM 仿真引擎（命令行）支持 Linux | **已确认** | 用户提供的官方资料确认 32/64 位 Linux 可执行程序存在 |
| AFSIM 的 IDE（Wizard）和 VESPA 组件"需要图形环境"，暗示配虚拟显示器可跑 | **已确认（来自用户提供资料）** | 未点名 Warlock 是否属于此列 |
| **Warlock 本身**是否有 Linux 版本、能否在 Xvfb/Xvnc 这种无实体显卡的虚拟环境里正常渲染 | **未验证** | 用户截图里 Warlock 跑在 Windows 上，是当前唯一的实测证据 |
| AFSIM 获取/分发受权限管控，不是公开可装的软件包 | **已确认** | 用户提供的官方资料 |

**这条不确定性是本文档"要不要投入做通用框架"这个决策的第一个前置阻断项**——如果
Warlock 在虚拟显示器里渲染不出来或者严重不兼容，整个方案的可视化部分就要换成 VESPA
（离线回放，不是实时镜像）或者放弃可视化、只做无头控制。**第 7 节的 M0 验证要最先做**。

## 3. 核心判断：不要每个软件都定制一套镜像链路，做一个通用底座

如果只为 AFSIM 写一套"Xvfb + Warlock + 自定义截屏协议"，明天要接 Office、后天要接别的
分析工具，就要重复造轮子——协议、前端组件、生命周期管理全部再写一遍，项目会越滚越大。

**关键认识：这个通用底座不需要自己发明，是成熟的开源组合**，业界已经用了很多年（远程
桌面类云产品、CI 可视化调试容器、云游戏轻量版都是这个模式）：

| 组件 | 角色 | 是否需要自研 |
|---|---|---|
| **Xvnc**（TigerVNC 自带，X server + VNC server 合一） | 虚拟显示器，任意 Linux 图形软件都能往里渲染，不关心跑的是什么 | 否，直接用现成二进制 |
| **noVNC** | 纯 JS/HTML5 的 VNC 客户端，Canvas 渲染 + WebSocket 传输，可直接跑在浏览器里 | 否，开源库，前端查看器组件基于它封装 |
| **websockify** | noVNC 项目自带，RFB（VNC 协议）↔ WebSocket 的转换桥 | 否，现成工具 |

三者拼起来，得到一条**跟具体软件完全解耦**的镜像通道——这就是要做的"通用框架"，不是
比喻，是真实可以照搬的开源技术栈。

## 4. 架构设计：新增 `guid`（通用界面守护进程），与 `browserd` 平级

参照 `browserd` 现有设计（懒启动、会话隔离、WS 推流、REST 管理接口）复刻一份，把
"Chrome 专属"换成"任意可执行文件"：

```
                    browserd（现有，Chrome 专属）          guid（新增，通用）
沙盒内进程管理        ensureChrome（懒启动 Chrome）          ensureXvnc（懒启动虚拟显示器）
画面通道              CDP Page.startScreencast → WS 推流      Xvnc framebuffer → websockify → WS 推流
输入通道              CDP Input.dispatchMouseEvent/Key       VNC(RFB) 协议自带双向输入，不用自己写转发逻辑
应用管理 REST          /tabs（新建/关闭/列举标签页）           /launch（"用这个可执行文件+参数启动一个应用"）
前端查看器            BrowserMirror.tsx（CDP-JPEG协议）       新增通用查看器组件（直接套 noVNC 官方 JS 客户端）
```

**每接入一个新软件，只需要一份"启动描述"**，不需要新写镜像/传输代码：

```jsonc
// 示例：接入 AFSIM Warlock
{ "app": "afsim-warlock", "exec": "/opt/afsim/bin/warlock", "args": ["<场景文件路径>"] }
// 示例：以后接入 Office（如果走这条路而不是路线 A 的"web 版 Office 服务"）
{ "app": "libreoffice-impress", "exec": "soffice", "args": ["--impress", "<文件路径>"] }
```

## 5. 与 agent 控制通道的关系（重要，避免误用）

**`guid` 这条镜像通道只服务于"人围观"，agent 不应该通过它操作软件。**

- VNC 是纯像素级协议，没有 DOM/选择器那种语义化抓手，agent 靠"看截图算坐标点鼠标"去
  操作是不可靠、低效、烧视觉模型 token 的操作方式（这也是 blade-agent 项目里"AI-native"
  设计原则反复强调的：优先给智能体语义化接口，而不是模拟人类操作界面）。
- AFSIM 这个案例里，agent 应该通过**无头的脚本/Python API/命令行接口**去读状态、下决策
  （见另一份关于 AFSIM 集成的讨论——引擎的命令行/脚本接口已确认 Linux 可用），这条路
  跟 `guid` 镜像通道完全独立、互不依赖。
- `guid` 镜像的价值单纯是"用户能看见 agent 操作的软件里正在发生什么"，跟 BrowserMirror
  的"用户可随时接管"是同一个设计精神，但**接管这件事在这里要不要支持，需要另外评估**
  ——VNC 协议本身支持双向输入没问题，但如果人在 Warlock 里手动点了什么，跟 agent 通过
  API 下发的指令会不会冲突（比如 agent 正在读状态、人突然改了仿真参数），这是需要单独
  设计的一致性问题，不是这次镜像通道本身要解决的。

## 6. 与 blade-agent 已有约束的关系

- **离线部署**：项目部署在断网环境（CLAUDE.md 硬约束），Xvnc/noVNC/websockify 这三个
  组件需要预打进沙盒镜像，不能指望运行时联网下载。
- **PyArmor 加密限制、单文件行数限制**等现有约束跟这个新服务无关（`guid` 大概率跟
  `browserd` 一样是 Go 写的独立二进制，不在 core/host 加密范围内）。
- **资源配额**：`browserd`/Chrome 当年做过一轮专门的 M0 内存调优 spike（把配额从"完整
  Chrome ~1GB"压到"裁剪后 4 tab 仅 ~124MB"）。`guid` + Xvnc + 一个图形软件的资源占用
  目前完全没有数据，必须重新做一轮同等严谨的验证，不能假设它会跟 Chrome 一样轻——图形
  软件的显存/内存占用变数很大，尤其如果软件依赖 OpenGL 硬件加速而 Xvnc 只有软件光栅化。

## 7. 建议的验证顺序（M0 spike，动手写代码前先做）

**第一步，不需要任何 blade-agent 代码改动，在任意一台 Linux 机器（先不用沙盒容器）上验证：**

```bash
Xvnc :99 -geometry 1920x1080 -depth 24 &
DISPLAY=:99 /path/to/afsim/warlock <场景文件>
# 用任意截屏工具确认画面：
DISPLAY=:99 import -window root /tmp/warlock-test.png
```

验证目标：
1. Warlock 能不能在没有真实显卡的虚拟显示器里正常启动、不崩溃；
2. 渲染出来的画面是否正常（地图、平台图标这些内容有没有花屏/黑屏/OpenGL 报错）；
3. 交互是否正常（能不能通过 VNC 客户端点击、拖拽地图）；
4. 资源占用量级（内存、CPU，作为后续沙盒配额规划的输入）。

**只有这一步验证通过，才值得投入第 4 节描述的完整 `guid` 服务开发**——如果 Warlock 在
虚拟显示器里渲染失败，需要退回考虑：只做无头引擎控制（放弃实时可视化，用 VESPA 事后
回放替代）、或者调研 Warlock 是否有可关闭硬件加速的渲染降级选项。

## 8. 粗略工作包拆分（详细任务待 M0 通过后再定）

| 工作包 | 内容 | 依赖 |
|---|---|---|
| WP0 | M0 验证 spike（见第 7 节） | 无，最优先 |
| WP1 | `guid` 服务本体（Go，ensureXvnc + websockify 集成 + /launch REST），参照 browserd 设计 | WP0 通过 |
| WP2 | 沙盒镜像/容器创建流程接入 `guid`（参照 `_docker_browserd.py` 注入 browserd 的现有机制） | WP1 |
| WP3 | 前端通用查看器组件（基于 noVNC 官方 JS 客户端封装，UI 上跟"浏览器"标签平级） | WP1 |
| WP4 | 会话隔离、资源回收、生命周期管理（复用 browserd 踩过的坑：懒启动、空闲回收、心跳） | WP1-WP3 |
| WP5（AFSIM 专属，不是通用框架的一部分） | AFSIM 引擎的无头控制通道（Python API/脚本），跟 WP1-WP4 并行、互不依赖 | 见另一份 AFSIM 专项讨论 |

## 9. 风险清单

| 风险 | 等级 | 说明 |
|---|---|---|
| Warlock 在 Xvnc 虚拟显示器里渲染失败/严重兼容问题 | **高，未验证** | 见第 7 节，M0 阻断项 |
| OpenGL 硬件加速依赖，软件光栅化性能/兼容性不可预期 | 中 | 常见于科学可视化类软件，需要实测 |
| `guid` + 图形软件的内存/CPU 占用未知，可能远重于 Chrome | 中 | 需要独立的资源调优 spike，不能套用 browserd 的配额结论 |
| VNC 像素级传输相比 CDP JPEG 差分帧，带宽/流畅度可能更差（尤其地图类持续动画场景） | 低 | RFB 协议本身有矩形差分优化，但需实测对比 |
| AFSIM 获取/分发受权限管控 | 中，非技术风险 | 用户自行解决访问渠道，不影响本文档的技术方案 |
| 人工接管与 agent API 控制的一致性问题（第 5 节提到） | 低，本轮不需要解决 | 如果决定支持"人工接管"，需要单独设计 |

## 10. 未决问题（需要用户拍板/推进）

1. **M0 验证谁来做、什么时候做**——这是所有后续投入的前提，建议先排期做这一步。
2. **要不要支持"人工接管" Warlock**（通过 VNC 客户端手动操作），还是这条镜像通道
   纯只读（人只看，不操作）？纯只读能省掉第 5 节提到的一致性设计问题，实现更简单。
3. **`guid` 的服务边界要不要设计成"任意软件"，还是先只服务 AFSIM 这一个具体场景**——
   本文档建议做成通用的（第 3、4 节的理由），但如果近期只有 AFSIM 这一个真实需求，
   也可以先按 AFSIM 的具体需要做一版最小实现，通用化留到第二个真实场景出现时再重构，
   避免过早为假设中的未来需求（Office 等）设计。
4. **AFSIM 的获取/授权渠道**——决定了后续能不能拿到 Linux 版本、Warlock 具体版本号，
   这是纯业务/合规问题，不在本文档技术范围内，但会阻塞 WP0 的具体执行。
