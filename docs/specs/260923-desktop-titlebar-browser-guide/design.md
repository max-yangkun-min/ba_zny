# 设计：桌面标题栏 + 浏览器插件引导

## 现状（已核实）

- 主窗口在 `web/apps/desktop/src/main/index.ts:121-133` 创建，未设 `frame`/`titleBarStyle`，用系统标题栏。主窗口加载远端 Blade Web（`serverState.url`），本地页是 `file://` 的设置/离线页。
- preload 桥 `web/apps/desktop/src/preload/index.ts` 暴露 `window.desktop`，按 `senderFrame` origin 分三类放行：本地页、Blade 顶层页、其余拒绝。**目前没有窗口控制接口。**
- web 侧 `apps/web/src/agent/lib/desktop-bridge.ts` 里 `isDesktopClient()` 判断 `window.desktop` 是否存在，现有 UI（RuntimePanel / SettingsDialog）已据此区分桌面/普通浏览器。
- 顶栏有两处实现：聊天页 `GlobalHeader.tsx`（`h-14`）、主页/多栏页 `UnifiedHeader.tsx`（`h-[52px]`），都基于 CSS 变量 `hsl(var(--background)/…)` 与 `backdrop-blur-xl`。
- 页面/布局根大量用 `h-screen` 撑满（`UnifiedShell.tsx`、`ChatOnlyLayout`、各 studio 页等 20+ 处）。`h-screen` = `100vh`，Electron 里 `100vh` 是**内容区高度**（不含 `frame:false` 后我们自绘的标题栏），所以不需要全局覆盖 `h-screen`，只需给这些页面顶部让出自绘标题栏的高度。

## 决策落点

### D-01/D-02/D-03：窗口 chrome + 拖拽 overlay

**主进程 `index.ts`**
- `createMainWindow()` 的 `BrowserWindow` 增加：
  - `frame: false`（自绘标题栏）。
  - `titleBarStyle: "hidden"`（Windows 上与 `frame:false` 并存兼容；不引入 `titleBarOverlay`，因为我们自己画按钮）。
- 新增 IPC（全部 `assertBladePage`，即只对 Blade 顶层页）：
  - `desktop:window-minimize` → `mainWindow?.minimize()`
  - `desktop:window-toggle-maximize` → 最大化/还原切换，返回 `{ maximized: boolean }`
  - `desktop:window-close` → `win.close()`（走现有「关窗收进托盘」逻辑，因为 `quitting` 为 false）
  - `desktop:window-maximized` → 返回当前是否最大化
- 主窗口监听 `maximize` / `unmaximize`，通过 `webContents.send("desktop:maximized-changed", boolean)` 推给 renderer，供按钮图标切换。
- `createSettingsWindow()` / 本地页保持系统标题栏？否——为统一观感，设置页也 `frame:false`，但**不**注入窗口控制按钮（D-03：本地页无按钮，靠「取消」关闭；主进程仍给它挂同样的拖拽 overlay 支持吗？设置页窗口不可缩放、非主窗口，保留简单：设置窗口 `frame:false` 后由主进程给它的 `webContents` 也挂一套最小化/关闭？——见「开放问题」）。

**preload `index.ts`**
- `DesktopBridge` 增加：
  - `windowMinimize(): Promise<void>`
  - `windowToggleMaximize(): Promise<{ maximized: boolean }>`
  - `windowClose(): Promise<void>`
  - `windowIsMaximized(): Promise<boolean>`
  - `onWindowMaximizedChanged(cb: (maximized: boolean) => void): () => void`（返回取消订阅函数；用 `ipcRenderer.on` 收 `desktop:maximized-changed`）。

**web `desktop-bridge.ts`**
- 增加同名 wrapper（`isDesktopClient()` 为 false 时惰性空操作），供标题栏组件消费。

**web 标题栏组件（新增 `apps/web/src/components/desktop/DesktopTitleBar.tsx`）**
- `if (!isDesktopClient()) return null`。
- 一个 `fixed inset-x-0 top-0 z-[…]` 的常驻顶层 overlay（D-02），高度 = `--desktop-titlebar-height`，内容分三区：
  - 左侧：Blade 标识（复用 `BrandLogos` 的 `variant="header"`），`-webkit-app-region: drag`。
  - 中间：弹性留白，`-webkit-app-region: drag`。
  - 右侧：最小化 / 最大化 / 关闭三个按钮，`-webkit-app-region: no-drag`，onClick 调对应 IPC。
- 关闭按钮 hover 红色，其余 hover 用 `hsl(var(--accent))`。
- 拖拽区覆盖登录页/设置弹窗/离线页，因为它是 overlay 且 `fixed`，不受这些页面有没有顶栏影响（D-02）。

**web 顶栏留白（`app.css` + 根组件）**
- 在 `App.tsx` 根（或 `main.tsx` 挂载后）根据 `isDesktopClient()` 给 `<html>` 或 `#root` 加一个类/`data-*`，注入 CSS：
  - `:root` 增加 `--desktop-titlebar-height: 36px`（桌面内生效，浏览器为 0）。
  - 桌面内给所有 `h-screen` 根容器让出顶部：用一条 `body { padding-top: var(--desktop-titlebar-height) }`？不行，会让 `h-screen` 根容器溢出。**正确做法**：`#root { height: calc(100vh - var(--desktop-titlebar-height)); margin-top: var(--desktop-titlebar-height); }` 只在桌面内生效——所有 `h-screen` 子元素相对 #root 撑满，自然让出自绘标题栏。需要核实 `#root` 当前没有显式 height（现状 `index.html` 只有 `<div id="root">`，CSS 无 `#root` 规则，可安全加）。
  - 桌面内 overlay 的 `top:0` 覆盖标题栏区域本身。

### D-05/D-06：浏览器插件引导简化

**`SettingsDialog.tsx` 的 `ConnectionPanel` / `DesktopExtensionPanel`**
- `ConnectionPanel` 里的「下载插件」卡片：普通 Web 保留原样（D-06）。
- `DesktopExtensionPanel` 重构为三步引导（D-05）：
  - 顶部一行状态：`readinessLabel` 保留（文件已准备 / 插件已连接 / 更新已生效 / 未准备）。
  - 三步卡片（1. 准备文件 → 2. 加载目录 → 3. 登录）保留现状那三步卡片但文案精简，去掉重复的「首次安装或升级」长段。
  - 按钮收敛为：
    - 主按钮「一键安装到 Chrome」（调 `prepareExtensionPackage()` + `openExtensionBrowser("chrome")`）。
    - 主按钮「一键安装到 Edge」（同上，edge）。
    - 次按钮「打开目录」（`openExtensionFolder()`）。
  - 删掉：单独「准备/更新插件」「复制目录」「复制 chrome://extensions」「复制 edge://extensions」按钮，以及「首次安装或升级」那一大段（四段说明合并为三步卡片）。
  - 保留「切换服务器后请到插件设置里改地址重新登录」这一条关键提醒（一句，不放长段）。
- `prepareExtensionPackage()` 与 `openExtensionBrowser()` 已存在于 `desktop-bridge.ts`，一键按钮直接复用，无需新增 IPC。

## 需要改动/新增的文件

| 文件 | 改动 |
| --- | --- |
| `web/apps/desktop/src/main/index.ts` | `frame:false`、窗口控制 IPC、maximize/unmaximize 事件推送 |
| `web/apps/desktop/src/preload/index.ts` | `DesktopBridge` 增加窗口控制方法 + 事件订阅 |
| `web/apps/web/src/agent/lib/desktop-bridge.ts` | 新增窗口控制 wrapper（惰性） |
| `web/apps/web/src/components/desktop/DesktopTitleBar.tsx` | 新增标题栏 overlay + 窗口控制按钮 |
| `web/apps/web/src/App.tsx` 或 `main.tsx` | 挂载 `DesktopTitleBar`；根注入桌面留白 |
| `web/apps/web/src/app.css` | `--desktop-titlebar-height` + 桌面内 `#root` 留白规则 + 拖拽区样式 |
| `web/apps/web/src/components/settings/SettingsDialog.tsx` | 简化 `ConnectionPanel`/`DesktopExtensionPanel` |

## 拖拽与点击的冲突边界

- overlay 左侧/中间区 `-webkit-app-region: drag`，按钮区 `no-drag`。
- overlay 整体 `pointer-events` 需谨慎：拖拽区要能接住 mousedown，但**不能挡住**下面页面顶栏里的可点击控件（如 GlobalHeader 的账号菜单、右侧按钮）。因此 overlay 高度 = 标题栏高度，且只在**页面顶栏上方**最顶部一条，而不是覆盖整个顶栏；`h-14` 顶栏顶部 36px 交给 overlay，下面的 20px 仍可交互。需要在 GlobalHeader/UnifiedHeader 顶部预留 36px（`padding-top`），否则拖拽区会压住账号菜单。
  - 替代：overlay 用 `pointer-events: none` 默认，仅拖拽区用 `-webkit-app-region: drag` 时 Electron 会自动接住拖拽事件而不拦截 click——实测 `-webkit-app-region: drag` 区域天然不触发 click，最干净。按钮区 `no-drag` 恢复 click。采用此方案，不额外加 padding。

## 补充决策（已确认）

- **D-07：登录页显示完整标题栏**（Blade 标识 + 窗口按钮 + 拖拽区）。登录页无 `GlobalHeader`，由常驻 overlay 统一提供，观感一致、可拖拽。登录页居中内容是 `min-h-screen`，随下方 `[data-desktop]` 规则自动让出 36px，视觉中心下移 18px，属预期。
- **设置窗口 / 离线页（file://）保持系统标题栏不变**，不加 `frame:false`——它们不可缩放、有「取消/修改地址」按钮，自绘窗口控制在这里没有收益，反而失去系统关闭按钮。**只有主窗口走自绘标题栏。**

## 留白机制（已选定，避免逐文件改 h-screen）

- 桌面客户端内给 `<html>` 加 `data-desktop` 属性（`main.tsx` 启动时同步判定，避免首帧闪烁）。
- `app.css` 增加非 layered 规则（优先级高于 Tailwind v4 的 layered utility）：
  - `:root { --desktop-titlebar-height: 0 }`，`[data-desktop] { --desktop-titlebar-height: 36px }`
  - `[data-desktop] #root { margin-top: var(--desktop-titlebar-height) }`（内容整体下移）
  - `[data-desktop] .h-screen { height: calc(100vh - var(--desktop-titlebar-height)) }`
  - `[data-desktop] .min-h-screen { min-height: calc(100vh - var(--desktop-titlebar-height)) }`
  - 覆盖全部 20+ 处 `h-screen`/`min-h-screen` 根容器，无需逐文件改；`#root` 无既有样式，可安全加 `margin-top`。
- 标题栏 overlay 是 `fixed inset-x-0 top-0 h-[36px]`，与 `#root` 的 `margin-top` 配合：标题栏占 0–36px，内容从 36px 起、高度正好到 100vh，无溢出无滚动。

## 其余实现边界

- **toast 偏移**：sonner 默认 `position="top-right"` 顶部约 16px，会被 36px 标题栏盖住。`AppToaster` 在桌面内传 `offset={52}`（36+16），非桌面不传。
- **fixed 定位的小控件**：`UnifiedShell` 窄屏展开按钮 `fixed top-3`、`WeChatBrowserGuide` `fixed top-3` 相对视口、不受 `#root` margin 影响。前者只在 `max-width:767px` 出现（桌面 1280 窗口不触发），后者只在微信浏览器出现，桌面内均不生效，可接受，记录不改。
- **拖拽区不拦截点击**：`-webkit-app-region: drag` 区域天然不触发 click，按钮区 `no-drag` 恢复 click，无需额外 padding。
- **关闭按钮走 `win.close()`**：命中现有「关窗收进托盘」handler（`quitting=false`），与当前系统标题栏 X 行为一致，不新增语义。
- **设置/离线窗口仍走系统标题栏**，不受 `frame:false` 影响。

## 验证

- `web/apps/desktop`：`pnpm typecheck`（含 tsconfig.test）+ `pnpm test`。
- `web/apps/web`：涉及组件无单测的用 `pnpm build` + `pnpm typecheck` 验证；有单测文件（如 `settings` 相关）跑对应测试。
- 手动：桌面客户端启动 → 拖拽/双击/三按钮/最大最小图标切换；打开登录页与设置弹窗验证可拖动；设置弹窗无窗口按钮；浏览器打开 Web 无桌面 UI；设置页「服务连接与浏览器」简化观感。
