# 技术设计

## 架构概览

手机端不重写界面，而是用一层原生壳加载现有的移动端网页。前端的移动端布局（`web/apps/web/src/components/mobile/`）已经存在且由宽度媒体查询自动生效，WebView 天然落到移动端分支，壳不需要注入任何标识。

```mermaid
flowchart TB
    subgraph 手机
        A[Capacitor 壳<br/>Android / iOS]
        A -->|WebView 加载| B[day.bladeai.com.cn:8020 等环境<br/>现有移动端网页]
        A -.原生能力.-> C[录音 / 剪贴板 / 文件 / 推送]
    end
    B -->|REST + Socket.IO| D[Blade Agent Server]
    C -.device token.-> D
    D -->|APNs| E[Apple 推送服务]
    D -->|webhook| F[IM 机器人]
    E --> A
```

壳只做三件事：加载 URL、桥接原生能力、处理生命周期。**任何业务逻辑都不进壳**，这样壳的发版频率极低。

### 为什么不是 PWA

Service Worker 要求 secure context，当前后端是明文 HTTP，PWA 无法注册，不构成可选项。即便两周后切到 HTTPS，原生壳在 iOS 推送、登录态保持这些方面仍不可替代。

## 目录结构

```
web/apps/mobile/           # Capacitor 壳工程
  capacitor.config.ts      # 远程 URL、插件配置
  android/                 # 生成的 Android 工程（含手改的网络与权限配置）
  ios/                     # 生成的 iOS 工程（含手改的 ATS 与推送配置）
  package.json
```

放在 `web/apps/` 下，纳入既有的 pnpm workspace。`android/` 与 `ios/` 是 Capacitor 生成的脚手架，需要入库（含手工修改的配置），但 review 时只需关注下面列出的几个文件。

## 明文 HTTP 的处理

| 平台 | 位置 | 做法 |
|---|---|---|
| Android | `android/app/src/main/res/xml/network_security_config.xml` | 仅对 `bladeai.com.cn` 及其子域允许明文，其余保持默认禁止。**不使用全局 `usesCleartextTraffic`** |
| iOS | `ios/App/App/Info.plist` | `NSExceptionDomains` 仅列出 `bladeai.com.cn` 并含子域 |

Socket.IO 会跟随页面协议走 `ws://`，被同一份配置覆盖，无需额外处理。

**两周后切 HTTPS 时不重新发包**：由各环境保留 HTTP → 301 → HTTPS，壳内硬编码的 HTTP 地址继续可用。上述两处明文例外需要保留，因为跳转前的第一跳仍是明文。

## 环境切换（摇一摇）

**不设 `server.url`。** 它是编译期常量，一旦写死就换不掉，测多环境只能重新发包。改为让壳加载本地引导页 `public/index.html`，由引导页决定去哪个环境。

```
启动 → 本地引导页
       ├─ 已记住上次选择 → 倒计时 2 秒自动跳转（触屏即取消）
       └─ 首次 → 预设环境列表 + 自定义地址输入
使用中 → 摇一摇 → 回到引导页（带 ?pick=1，停下等选，不自动跳）
```

### 摇一摇为什么必须写在原生层

明文 HTTP 不是 secure context，远程页面里的 `DeviceMotionEvent` 不可用；`@capacitor/motion` 只是包了同一个 Web API，同样不行。所以只能用原生传感器。

| 平台 | 实现 | 位置 |
|---|---|---|
| Android | `SensorManager` 加速度阈值 2.7g + 1.5s 冷却，仅前台监听 | `MainActivity.java` |
| iOS | 系统原生 shake 手势 `motionEnded(.motionShake)` | `AppDelegate.swift` |

两处都**不与 JS 约定任何协议**，原生直接把 WebView 拉回引导页。理由：远程页面加载失败时也要能摇回来，而那正是最需要切换环境的时刻——如果依赖页面里的 JS，页面挂了就永远出不来。

iOS 写在 `AppDelegate` 而非新建 ViewController 子类，是因为 shake 事件会沿 responder chain 冒泡到这里，这样不必手改 `project.pbxproj` 登记新文件。

### debug 与 release 的分化

引导页允许输入任意地址，但明文放行与导航白名单都是编译期的。便利留给测试，正式包不留口子：

| | debug | release |
|---|---|---|
| `network_security_config` | `base-config` 全放开（`src/debug/res` 覆盖同名资源），便于连局域网地址 | `false` + 仅 `bladeai.com.cn` 及子域 |

已实际构建两种包并用 `aapt2` 核对过生效结果。

### OAuth 顶层导航白名单

Capacitor 对不在 `server.allowNavigation` 内的顶层导航会交给系统浏览器。Blade 的飞书
登录实际经过 `day:8020 → day:19000 → open.feishu.cn → accounts.feishu.cn →
day:19000 callback → day:8020 callback`；如果只放行 Blade 域名，飞书授权和 callback
会分属浏览器与 App 两套 Cookie/localStorage，App 永远拿不到登录态。

正式壳只额外放行飞书/Lark 的开放平台与账号页四个 HTTPS 主机，不使用
`*.feishu.cn` 这类宽泛规则。页面内部的 CDN、统计等子资源不是顶层导航，不进入这份
白名单。

## 明文 HTTP 下的设备能力

明文 HTTP 不是 secure context，部分 Web API 在 WebView 中不可用。逐项核查后，**本期不需要建原生能力抽象层**：

| 能力 | 现状 | 结论 |
|---|---|---|
| 剪贴板 | `apps/web/src/lib/utils.ts` 的 `copyToClipboard()` 已有 `document.execCommand("copy")` 兜底（#2734 前在 `agent/lib/utils.ts`），注释写明是为 insecure context 准备的 | **无需处理**，团队已解决 |
| 语音输入 | 走流式架构（`asr:start` → 持续 `asr:audio` PCM 帧 → `asr:final`），后端只有流式 provider。原生录音插件只能给整段文件，拿不到实时 PCM 流 | **本期不做**，HTTPS 上线后 `getUserMedia` 自动可用，现有代码不用改 |
| 文件选择 | WKWebView 原生支持；Android 需 `onShowFileChooser` | Capacitor 默认已处理 |
| `blob:` 下载 | Android `DownloadListener` 抓不到 `blob:` URL。**这一项与 HTTPS 无关，切换后依然存在** | **本期不做**，见「已知限制」 |

壳内唯一需要的适配是 `apps/web/src/lib/native-shell.ts`：通过 Capacitor 注入的 `window.Capacitor` 全局对象访问插件，不给 `apps/web` 增加 `@capacitor/*` 依赖，浏览器里是空操作。它负责后台超时回前台重载。

## 前端更新机制

壳加载远程页面，后端发版即生效。`server/app.py:132-133` 已配置正确的缓存策略（`index.html` 为 `no-cache`，hash 资源为 `immutable`），无需改动。

壳监听 Capacitor 的 `appStateChange`，后台停留超过阈值后回前台时 reload，避免用户长期挂在旧版前端。

## iOS 推送 **（本期不做，延后）**

以下设计保留备用，本期不实施。

### 数据

`server/db_models.py` 新增一张表，记录 device token 与用户的绑定：

```
push_devices: id, user_id, platform, token, created_at, updated_at
```

同一 token 重复上报时更新而非新增。

### 触发点

| 场景 | 信号 |
|---|---|
| 任务完成 | `socketio_chat_handlers.py` 的 `chat:end` |
| 等待用户回答 | AskUserQuestion 工具触发时 |

### 抑制规则

用户正在查看该会话时不推送。判断依据是该用户是否有 Socket.IO 连接处于对应 session room 中——这个状态服务端已经持有，不需要前端额外上报。

### 失败处理

推送是旁路，不得影响会话流程。APNs 不可达、token 失效等一律记录日志后继续。

**部署前置**：需要验证 `beta.bladeai.com.cn` 所在服务器能否连通 `api.push.apple.com`。这一步不能假设。

**环境陷阱**：TestFlight 分发的构建使用 production APNs 环境。配成 development 的表现是"真机调试能收到、发给同事收不到"。

## 通知兜底 **（本期不做，延后）**

原设计为群机器人 webhook，但该方式只能发到群，无法单发同事。要按人送达需走飞书自建应用（获取 user_id 后调消息接口），涉及应用创建、权限申请与用户 ID 映射，与 webhook 不是一个量级，需另行设计。

本期不实施。

## 连接入口

### 位置

`ChatInput` 工具条中，`+` 按钮右侧新增独立图标按钮（lucide 的 `Plug`）。

**不并入 `+` 菜单**：该菜单已有 12 项（上传文件、上传文件夹、回到之前某步、整理对话、导出会话、回放对话、分享会话、提取技能、生成应用、规划模式、思考模式、模型选择），继续堆积会加剧过载。

### 面板内容

```
即将支持
  连接到我的电脑         [敬请期待]
  连接代码仓库           [敬请期待]   副标题：GitHub / GitLab / Gitea
  连接飞书              [敬请期待]
```

主条目使用业务语言。代码仓库的三个具体名称放副标题——技术用户能识别，非技术用户不被干扰。

### 不进 SDK

这些条目尚未开放，只用于展示内置产品未来可能支持的连接方向，因此暂时只实现在 `web/apps/web/`。实际开放共享能力时，应先将连接框架下沉到 SDK、条目做成可注入。

## 覆盖面

按 `.claude/skills/coverage-scan/SKILL.md` 逐项核对：

| 检查项 | 结论 |
|---|---|
| 谁调用 `ChatInput` | `ChatView`、`SessionDetail`、`AppDevPage`、ship-attack 全家、**`MobileChatPage`** |
| 手机端会不会看到连接入口 | `MobileChatPage` 直接使用完整 `ChatInput`；当前条目均未开放，因此继续在手机端隐藏整个入口 |
| 两份平行聊天 UI | `agent-react` 有独立 `ChatInput`，本次有意不同步，理由见上 |
| **`agent/` 层的第三个消费者** | `browser-extension` 通过 `#blade-agent-ui` 别名直接编译 `apps/web/src/agent/`，但该别名**只映射 `src/agent/`**。因此 `agent/` 下不得反向依赖 `@/components/`、`@/hooks/`（现状是 0 处引用）。连接入口据此改为放在 `agent/components/chat/` 并只用内部依赖 |
| REST 与 Socket.IO 两条路径 | 推送触发点在 Socket.IO 侧；REST 侧无对应场景 |
| 流式与历史两条通道 | 本次不改变事件序列与渲染结果，不涉及 |
| 移动端样式 | `app.css` 的 `chat-compact` / `mobile-input-compact` 会作用到新按钮，需实际验证尺寸 |

## 测试策略

按仓库约定，只对会真实回归的地方写测试：

本期落地的代码里没有值得写测试的逻辑：App 内下载安装与推送都不做了，剩下的是 Capacitor 配置、连接面板文案、发布脚本这类"读一眼就知道对不对"的东西。

已有的 `tests/test_dockerfile_web_workspace.py` 会守住"新增 workspace 包必须同步 Dockerfile"，本 PR 正是被它拦下过一次。

原生壳依赖真机行为，用手动验证清单覆盖，不做自动化。

## 安全考虑

- **明文传输**：两周内 token 与会话内容在公网明文传输，团队已知悉并接受。切 HTTPS 后自动消除
- **签名密钥**：Android 签名密钥必须妥善备份，丢失后所有用户需卸载重装
- **明文例外范围**：Android 与 iOS 的明文放行都限定到单个域名，不做全局放开
- **device token**：与 user_id 绑定，跨用户隔离沿用现有鉴权

## 已知限制

| 限制 | 影响 | 处理 |
|---|---|---|
| HarmonyOS NEXT 装不了 APK | 华为新机同事无法使用 App | 走手机浏览器 |
| TestFlight 构建 90 天过期 | 到期后 App 打不开 | 需要定期重传，设日历提醒 |
| iOS 在离线部署环境不可用 | TestFlight 需要外网 | 本次为公网内测，不受影响；对外说明时需注明 |
| Android 无推送 | 与 iOS 体验不对等 | 推送整体延后 |
| 手机端无法下载文件 | `blob:` URL 的下载被 WebView 拦住，且切 HTTPS 也不会好转 | 手机上以预览为主（`MobileFilePreview` 已支持），下载走电脑端 |
| 手机端无语音输入 | 明文 HTTP 下 `getUserMedia` 不可用 | HTTPS 上线后自动恢复 |
</content>
