# Windows 桌面客户端设计

## 1. 架构概览

本地界面与远端 Web 分离；主进程拥有服务器设置、窗口、托盘、受管进程与插件目录。远端页面不获得 Node.js、文件系统或任意进程执行能力。桥接只对所选 Blade 顶层页面开放；OAuth 外部页面、iframe 和普通外链不能调用本机接口。

```mermaid
flowchart LR
  Shell[Electron 本地设置与托盘] --> Web[所选服务器的现有 Web]
  Web -->|BladeClient 同源请求| Server[现有 Blade Server]
  Web -->|受限 preload bridge| Main[Electron 主进程]
  Shell --> Main
  Main -->|启动与停止| Daemon[内置 Go daemon]
  Daemon -->|现有连接协议| Server
  Server --> Sandbox[普通会话继续用沙盒]
  Main --> Files[固定目录的插件文件]
  Browser[用户 Chrome / Edge] -->|开发者模式加载| Files
  Browser -->|现有插件连接与登录| Server
```

Electron 安全基线：`nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`，校验 IPC sender frame 与当前 origin；不向 renderer 暴露原始 IPC。

现有 SSO 跳转必须真实验证：认证页面可以按受控导航流程完成登录，但不继承 Blade 的本机桥接权限。普通外链交给系统浏览器。客户端不新增静默默认信任任意导航目标的逻辑。

## 2. 代码基线与落点

设计基线：issue #2953 引用的 `fede14736b6548977b39c69584b4dd9e47402597` 不在本 worktree（本地为 `8b1c457c`，`feat/toolchain-collapse-compaction` 分支，与 origin/main 已分叉；该 commit 尚无法从 origin 拉取确认）。落地实现前需在基线分支重新核对一次本表 diff，以当时代码为准。

| 领域 | 现有代码 / 建议改动 |
| --- | --- |
| 桌面工程 | 新建 `web/apps/desktop/`，纳入 `web/pnpm-workspace.yaml` 的 `apps/*`（现有 `apps/*` 已自动匹配）；建议 `src/main/{index,settings,daemon-manager,extension-manager}.ts`、`src/preload/index.ts`、本地设置/引导页面和打包配置 |
| 身份接线 | `web/apps/web/src/agent/stores/auth-store.ts`：`finishAuth`、`finishCookieHydration`、`logout` 三条路径；新增内置 Web 专用 desktop bridge adapter，身份确认后调用，不根据持久化的 `user` 直接启动 |
| 后端访问 | 通过 `@/agent` 导出的 `apiFetch` / `apiFetchResponse` 等现有 BladeClient 封装获取 daemon 凭据及插件包；不新增无 token 的原生 fetch |
| 本机设置 UI | `web/apps/web/src/components/settings/RuntimePanel.tsx`：复用实例/密钥领域能力（`/api/daemon/instances`、`/api/daemon/key`），明确客户端管理状态，避免另造机器清单 |
| daemon 连接 | `builtin/clis/blade-cli/internal/cmd/daemon.go`、`internal/daemon/client.go`：`newDaemonConnectCmd`、`RunClient`、`ClientConfig`、进程记录及连接状态；主进程前台启动子进程，不使用 `-d` 后失去所有权 |
| 密钥接口 | `server/src/blade_agent/server/routes/daemon.py`：`list_instances` 已返回 `get_key` 的 key；`generate_key` 会轮换并 `disconnect_user_daemons`，禁止每次启动调用。缺少 key 时增加窄的 get-or-create 语义（并发时复用已有值），不要把现有「重新生成」改成不轮换 |
| 密钥存储 | `server/src/blade_agent/server/daemon_store.py`：`get_key` 已存在但无 get-or-create；新增应原子完成，不先查后无条件覆盖；如改 async 路由，数据库同步操作在线程池中执行 |
| daemon 所有权 | `claimClientSingleton`（`client.go`）当前会调用 `stopExistingClient` 杀掉同记录实例，不能直接沿用为桌面托管行为；给客户端启动增加显式 owner/managed 语义并贯通冲突检查、记录、停止和升级；不改变独立 CLI 的既有业务用途 |
| daemon 升级 | `internal/daemon/upgrade_rpc.go`、`upgrade_windows.go` 与服务端升级入口：托管实例拒绝原地自升级并给出「通过客户端安装包更新」的可理解提示；仅前端隐藏按钮不够 |
| 插件发布包 | `server/src/blade_agent/server/browser/routes.py`：`download_extension` 鉴权下载 `/api/browser/extension.zip`，内联 `zipfile` 打包并写入 `config.js` 当前服务地址（经 `_packaged_extension_config`）；复用，不另造打包器 |
| 插件配置 | `browser-extension/manifest.json`、`src/bg/auth.js`、`src/bg/connection.js`、`background.js`：已有 `chrome.storage.local` 服务器与身份存储（`serverUrl`、`auth`、`authServerUrl`），必要时补构建标识上报；保留现有权限与连接语义 |
| 构建 | 新增 Windows 桌面构建工作流，与现有 Web/镜像发布解耦；检查 `web/package.json` 递归 build/typecheck，避免普通 Web 构建意外生成桌面安装包 |

## 3. 核心接口与数据所有权

建议内部接口（非公共 SDK API，名字可调整）：

```ts
// Web adapter 只在服务端身份确认后提供必要信息。
type DesktopIdentity = { userId: string; daemonKey: string };
// server origin 来自主进程设置，不能由网页任意指定。
interface DesktopBridge {
  connectMachine(identity: DesktopIdentity): Promise<void>;
  disconnectMachine(): Promise<void>;
  getMachineStatus(): Promise<MachineStatus>;
}
// 本地设置页独有权限，不暴露给远端内容。
interface DesktopSettings {
  setServer(url: string): Promise<void>;
  openExtensionFolder(): Promise<void>;
}
```

- 主进程是进程所有权、当前服务器和用户主动断开状态的唯一持有者；Web 的在线展示是投影，不自行再启动进程。
- 主进程仅接受当前已加载服务器、顶层文档的调用；异步准备结束时重新核对当前身份/服务器，过期结果丢弃。不得用缓存身份绕过服务端确认。
- 凭据不进入 URL、日志、错误截图或普通设置 JSON；交付时审查当前 daemon 记录中保存 key 的路径和访问权限，必要时对托管运行记录作最小调整。不暴露通用 shell 桥接。
- daemon 工作目录使用稳定的用户可写目录，不使用安装目录/临时目录；不改变普通会话的 runtime 选择。
- 插件解压先进入 staging，拒绝路径穿越和目录外写入，校验 manifest 与入口文件再提交到固定目录；下载/解压失败保留旧包。客户端更新插件文件与浏览器重新加载是两个独立步骤。
- 采用现有进程/连接反馈或最小结构化状态输出显示状态，不靠解析易变日志、不用「启动成功」冒充「连接成功」。

## 4. 生命周期与恢复

| 触发 | 预期行为 |
| --- | --- |
| 启动/恢复登录 | 加载服务器 Web → 服务端确认身份 → 复用/原子创建 key → 检查已有实例 → 启动受管 daemon → 实际连接后显示在线 |
| 刷新 Web | 身份重新确认，已存在的同身份受管进程保持单一，不重复创建 |
| 主动断开 | 停止自己的进程，本次客户端运行期间保持断开，直到用户主动连接 |
| 切换服务器/账号 | 先停旧连接，再装载/确认新身份，旧异步回调无权重新连接 |
| 断网 | 展示连接中/断线，使用 daemon 自身重连，不额外叠加第二套网络重试循环 |
| daemon 崩溃 | 显示失败并提供重连；不无限快速拉起 |
| 退出/异常结束 | 停止并回收自己的 daemon；Windows 使用可验证的父子进程生命周期机制，验证任务执行中的退出行为 |
| 发现用户已有独立 daemon | 不杀进程、不重复连接，展示已有连接并说明归属；完整退出不影响该独立进程 |

## 5. 测试策略

测试只覆盖真实易回归边界：身份切换、密钥并发、进程所有权、退出恢复和安全解压。文案、常量、类型和配置不机械新增测试。若新增 Python 请求路径，给出同步 IO 不阻塞 event loop 的检查；涉及热路径时补针对性性能证据。

关键验证组合（不穷举无关矩阵）：

| 组合 | 预期 |
| --- | --- |
| token 登录 + cookie/SSO 恢复两条身份路径 | 均在确认身份后自动连接；仅缓存用户信息时不连接 |
| 已有 key + 首次并发创建 | 已有 key 不轮换、其他机器不断线；并发首次创建不会互相轮换 |
| 本机在线 + 新建普通会话 | 本机作为远程机器可被调用；普通新会话的命令/文件仍在沙盒 |
| 刷新/重复启动 + 主动断开 | 一个客户端实例、一个受管 daemon，无重复登记；主动断开不被刷新覆盖 |
| 覆盖升级/卸载 + 独立 daemon 已存在 | 自己的进程正常处理、配置保留；不杀已有实例、退出不影响它 |

需要真实浏览器、sandbox 或离线能力才能证明的结果，不能用 mock 或「类型检查通过」替代。Windows 真机验收已在实施阶段完成并记录于 tasks.md 证据表；缺少环境时应记录阻塞和未验证项，不能以 CI 通过降低准出标准。
