# 技术设计文档

对应需求文档：[requirements.md](./requirements.md)

## 一、架构概览

### 1.1 切换策略：同路由 + 视口判断

移动端与桌面端共用同一套路由和 URL，在**页面组件内部**按视口宽度分叉，而不是在 `App.tsx` 的路由表里分叉。

```mermaid
graph TD
    A["路由 /"] --> B["HomePage"]
    B --> C{"useIsMobile()"}
    C -->|"是"| D["MobileHomePage"]
    C -->|"否"| E["UnifiedShell + HomeContent（现状）"]

    F["路由 /chat/:sessionId"] --> G["ChatRouteBridge"]
    G --> H{"useIsMobile()"}
    H -->|"是"| I["MobileChatPage"]
    H -->|"否"| J["AppShell（现状）"]
```

选择理由：

- URL 不分裂，分享链接在手机和电脑上都能打开，无需维护两套地址或做 UA 重定向
- 分叉点下沉到页面内部，`App.tsx` 路由表零改动，其它 30 余条路由完全不受影响
- 视口宽度而非 UA 判断，窗口缩放和 DevTools 设备模拟都能实时生效，便于开发调试

不选独立 `/m/*` 路由或独立 Vite entry 的原因：前者要维护两套 URL 与重定向规则，后者要重复装配鉴权、路由、Socket 连接，对「只做两个页面」而言成本过高。

### 1.2 分层与复用边界

```mermaid
graph TB
    subgraph Mobile["移动端新增（src/components/mobile/）"]
        MS["MobileShell"]
        MD["MobileSessionDrawer"]
        MH["MobileHomePage"]
        MC["MobileChatPage"]
        MK["MobileComposer"]
        MSC["MobileScenarioCards"]
    end

    subgraph Shared["复用层（不改或微改）"]
        CV["ChatView"]
        ML["MessageList / AssistantTurnBlock / ToolCallBlock"]
        GH["GreetingHeader"]
        UCS["use-create-session（新抽取）"]
        ST["Zustand stores + apiFetch + Socket.IO"]
    end

    subgraph Desktop["桌面端（零改动）"]
        US["UnifiedShell / AppShell"]
        CI["ChatInput"]
        HI["HomeInput / QuickScenarioCards"]
    end

    MH --> MK
    MH --> MSC
    MH --> GH
    MH --> UCS
    MC --> CV
    CV --> ML
    CV -.->|"默认"| CI
    CV -.->|"移动端注入"| MK
    MS --> MD
    MH --> MS
    MC --> MS
    Mobile --> ST
    Desktop --> ST
    Desktop --> UCS
```

复用边界的划分原则：**壳层与输入层重写，内容层复用**。

- **壳层重写**：桌面端 `UnifiedShell` 基于 `react-resizable-panels` 的可拖拽三栏，在手机上没有意义
- **输入层重写**：`ChatInput.tsx` 有 2373 行，承载斜杠命令菜单、`@` 文件补全、模型选择器、键盘快捷键、拖拽上传；本期移动端只需要「文本发送 + 停止」，新写约 150 行远比给 2373 行加断点分支便宜，且不会影响桌面端
- **内容层复用**：`MessageList`、`AssistantTurnBlock`、`ToolCallBlock` 本身是纵向消息流，天然适配窄屏，只通过既有的 `classNames` 定制机制收窄内边距

## 二、组件设计

新增文件全部位于 `web/apps/web/src/components/mobile/`。

### 2.1 MobileShell

移动端页面外壳，提供顶栏、内容插槽和抽屉容器。

```tsx
interface MobileShellProps {
  title?: ReactNode          // 顶栏中间标题，聊天页显示会话 intent
  actions?: ReactNode        // 顶栏右侧操作区
  children: ReactNode
}
```

- 根容器高度用 `h-[100vh] h-[100dvh]` 双声明（详见 3.1）
- 顶栏左侧固定为菜单按钮，点击打开 `MobileSessionDrawer`
- 顶栏 `padding-top: env(safe-area-inset-top)`
- 抽屉开合状态由 `MobileShell` 内部 `useState` 持有，不进 Zustand（仅 UI 局部状态，无跨组件消费方）

### 2.2 MobileSessionDrawer

左侧滑出抽屉，内容为历史会话列表与「新建对话」入口。

- 基于 `radix-ui` 的 `Dialog`（已在依赖中，不引入新包），配合 CSS `transform` 做左侧滑入动画，并复用其焦点管理与 `Esc` 关闭能力
- 数据源直接读 `useSessionStore`，与桌面端 `SessionList` 同源；列表项样式为移动端专写，行高不小于 44px
- **不做边缘滑动手势**：iOS Safari 左缘是系统返回手势区，自定义滑动会与之冲突；只保留汉堡按钮点击开合
- 点击会话项：关闭抽屉 → `navigate("/chat/" + id)`

### 2.3 MobileHomePage

```
MobileShell
└── 问候语（复用 GreetingHeader）
└── MobileScenarioCards（横向滚动小卡）
└── MobileComposer（发送即建会话并跳转）
```

发送逻辑调用共享 hook `useCreateSession()`（见 2.7），不复制 `HomePage` 的实现。

### 2.4 MobileScenarioCards

`QuickScenarioCards`（881 行）的移动端布局版本，只做横向滚动的小卡片布局。

数据获取无需抽取：`QuickScenarioCards` 用的是 TanStack Query 的 `useQuery`，移动端组件以**相同的 queryKey** 再调一次即可，缓存由 TanStack Query 自动共享。

### 2.5 MobileChatPage

```tsx
<MobileShell title={session?.intent}>
  <ChatView
    sessionId={sessionId}
    components={{ Composer: MobileComposer }}
    classNames={{ messageListContent: "px-3", toolCall: "…" }}
  />
</MobileShell>
```

工具调用与思考过程**沿用 `ToolCallBlock` 的现有折叠行为**：流式进行中自动展开，结束后折叠，点击标题行可手动展开。该行为在移动端同样合适，本期不改动其默认值，移动端只通过 `classNames.toolCall` 收窄内边距与字号。

### 2.6 MobileComposer

```tsx
interface ComposerProps {
  onSend: (content: MessageContent, options?: SendOptions) => void
  onStop: () => void
  isStreaming: boolean
  isStopping: boolean
  // ChatView 传给 ChatInput 的其余 props 均为可选，MobileComposer 忽略
}
```

- 自增高 textarea，`font-size: 16px` 起（防止 iOS 聚焦放大），最多约 5 行后内部滚动
- 右侧单按钮：非流式态为发送，流式态切换为停止
- 位于 flex column 底部，**不使用 `position: fixed`**（iOS 键盘弹出时 fixed 元素定位会失效）
- 容器 `padding-bottom: env(safe-area-inset-bottom)`

### 2.7 对现有代码的三处改动

1. **`ChatViewComponents` 增加 `Composer` 槽位**

   `web/apps/web/src/agent/components/chat/customization.ts` 已有 `classNames / components / renderers` 三类定制点，但输入框是硬编码的。补上：

   ```ts
   export interface ChatViewComponents {
     // …既有槽位
     Composer?: ComponentType<ComposerProps>
   }
   ```

   `ChatView` 内部改为 `const Composer = components?.Composer ?? ChatInput`。不传时行为与现在完全一致，桌面端零影响。

   注意：`apps/web/src/agent/` 是应用内部代码，与对外发布的 `packages/agent-react` 是两份独立代码，此改动**不触及公开 SDK API**，无需更新 `api:check` 基线。

2. **抽取 `use-create-session.ts`**

   `HomePage.tsx` 中约 130 行的 `handleSend`（创建会话 → 上传附件 → 写入场景配置 → 跳转 → 发首条消息）抽到 `src/components/home/use-create-session.ts`，桌面与移动端共用。附件上传分支保留在 hook 中（桌面端仍在用），移动端调用时传空附件数组。

3. **`index.html` viewport meta**

   加 `viewport-fit=cover` 以启用 `env(safe-area-inset-*)`。**不加** `user-scalable=no` 或 `maximum-scale=1`，避免破坏无障碍缩放。

## 三、移动端专有技术点

### 3.1 视口高度：dvh 双声明降级

iOS Safari 地址栏伸缩会导致 `100vh` 抖动，正确单位是 `100dvh`。但项目 browserslist 钉的是 `Chrome >= 103`，而 `dvh` 需要 Chrome 108+ / Safari 15.4+。

**方案：CSS 双声明降级**，不修改全局 browserslist：

```css
height: 100vh;   /* 老浏览器兜底 */
height: 100dvh;  /* 支持则覆盖 */
```

不支持 `dvh` 的浏览器会忽略第二条声明，退回 `vh`（仅表现为地址栏伸缩时轻微抖动，功能不受影响）。选择降级而非放宽 browserslist，是为了避免为一个局部特性改动影响全站构建产物的配置。

### 3.2 软键盘

- 输入区作为 flex column 的最后一项，随内容区高度自然被顶起，不用 `fixed`
- 自动滚底复用项目已有的 `use-stick-to-bottom`（`MessageList` 已在使用），不新写滚动逻辑
- 不监听 `visualViewport` 做手动补偿；仅当真机验收发现遮挡时才追加，避免预先引入复杂度

### 3.3 触控与安全区

- 所有可交互元素点击区不小于 44×44 CSS 像素
- 顶栏 / 抽屉顶部 `env(safe-area-inset-top)`，输入区 `env(safe-area-inset-bottom)`
- 消息复制按钮（`MessageActions`）是常驻元素，移动端保留；其 `copyToClipboard` 已内置 `execCommand` 回退，HTTP 非安全上下文下仍可用
- 部分组件（`UserMessageBubble`、`TurnNavRail` 等）存在 `group-hover` 显隐的元素，移动端无悬停态。第一版不预先处理，真机验收发现不可达或占位时再逐个收敛
- 消息区**不加** `user-select: none`，保留长按选中复制

### 3.4 断点

统一使用 `767px` 作为分界，与 `UnifiedShell` 中已有的 `useMediaQuery("(max-width: 767px)")` 保持一致，避免出现第二套断点标准。

新增 `src/hooks/use-is-mobile.ts`：

```ts
export function useIsMobile() {
  return useMediaQuery("(max-width: 767px)")
}
```

注意 `useMediaQuery` 初值为 `false`，首帧会先渲染桌面布局再切换。若真机上出现可见闪烁，改为在 hook 初始化时同步读取 `window.matchMedia(...).matches` 作为初值。

## 四、本地运行方案（局域网直连）

后端 CORS 已是 `allow_origins=["*"]`，vite 已配置 `allowedHosts: true` 并代理 `/api`（含 ws 升级）与 `/socket.io` → 手机访问的是**同源地址**，不涉及跨域，WebSocket 也走同一代理。唯一缺的是监听地址。

改动：

- `web/apps/web/vite.config.ts` 增加 `server.host: true`（免去每次记 `--host`）
- `dev.sh` 中后端启动命令增加 `--host 0.0.0.0`

使用步骤（写入 `docs/DEVELOPMENT.md`）：

1. 启动后端与前端（`./dev.sh`）
2. `ipconfig`（Windows）/ `ifconfig`（macOS）查开发机局域网 IPv4
3. 手机连同一 WiFi，浏览器访问 `http://<开发机IP>:5927`

常见故障：

| 现象 | 原因与处理 |
|---|---|
| 手机连不上 | Windows 防火墙未放行 5927，首次弹窗选「专用网络」 |
| 同一 WiFi 仍不通 | 公司 WiFi 开启了 AP 隔离；改用手机热点让电脑连过来 |
| 剪贴板/摄像头不可用 | HTTP 非安全上下文所致；本期功能不依赖，后续需要时再上 HTTPS |

调试方式：开发机为 Windows，iOS Safari 无法远程调试，日常迭代用 Chrome DevTools 设备模拟 + Android Chrome `chrome://inspect`，iOS 仅做最终视觉验收。

## 五、测试策略

`apps/web` 当前无测试基建（vitest 仅存在于 `packages/agent-client` 与 `packages/agent-react`）。本期**不新建测试框架**，采用：

1. **静态检查**：`pnpm typecheck` + `pnpm lint` 必须通过
2. **桌面回归**：确认 `ChatView` 在不传 `components.Composer` 时仍渲染 `ChatInput`；桌面首页发送流程在抽取 hook 后行为不变
3. **移动端手动验收清单**（真机执行）：
   - 首页布局正常，无横向滚动（320px / 390px / 767px）
   - 聚焦输入框：键盘不遮挡、页面不放大
   - 发送 → 建会话 → 跳转 → 流式输出 → 自动滚底
   - 工具调用块默认折叠，点击展开
   - 点击停止可中断生成
   - 抽屉开合、切换会话后消息正确加载
   - 锁屏解锁 / 切后台再回前台：WebSocket 重连正常
   - 横竖屏切换不破版

## 六、安全考虑

- 本期以 HTTP 暴露开发机到局域网，**仅限开发环境**，不作为部署方案；文档中明确标注
- 后端 `allow_origins=["*"]` 是既有配置，本期不改动，也不因移动端需求放宽任何鉴权
- 移动端与桌面端共用同一套鉴权链路（`apiFetch` 携带 bearer token），不新增任何绕过路径
- 不引入新的第三方依赖，抽屉基于已有的 `radix-ui` 实现

## 七、后续扩展方向（本期不做）

- 附件上传（拍照/相册/文件）—— 需要 HTTPS 安全上下文
- 模型选择、规划模式、深度思考开关 —— 收进「更多」抽屉
- 软件工厂项目列表、内置浏览器、日志工作区（原型第 01/03 屏）
- PWA 安装与离线支持 —— 需要 HTTPS 与 Service Worker
