# 设计文档：remote-mobile（手机作为 blade 远程执行端点）

> 取代旧 `remote-adb` 方案。旧方案让手机 App 翻译 adb 动词、走 mDNS/TLS 配对，结果在"想要标准
> adb 命令"和"不想配对"之间自相矛盾，且引入 mobiled 注入。本方案改为：手机 = 一台 blade ln 型设备，
> 命令 `exec` 到手机侧 PRoot Linux 环境执行，需要系统权限时按用户选择的模式（Shizuku / 真 adbd）执行。

## 1. 总体架构

```
沙盒 AI
  │  blade remote-mobile exec <手机> -- <shell 命令>
  ▼
Blade 后端（复用 daemon 路由）
  │  daemonrpc 协议（execute_command / read_file / list_dir / write）
  ▼
手机 App 内置 daemon（主动连出，等价 blade ln 的电脑 daemon）
  │  执行 shell 命令
  ├─ 简单 Linux 命令 → 直接在 PRoot 里执行（零 adb / 零 Shizuku）
  ├─ Shizuku 模式      → Shizuku 拿 shell uid，exec 系统级命令（pm/am/logcat）
  └─ 真 adbd 模式      → libadb 连本机 adbd，openStream("shell:<cmd>")
```

**关键**：
- 「手机是否连上」= 「daemon 是否连上」，与 adbd 状态**彻底解耦**。
- 命令是 shell（`pm install` / `am start` / `logcat` / `ls`），不是 adb 协议。
- 多数操作走 PRoot 直接 exec，不碰 Android 系统，自然免配对。

## 2. 手机侧 daemon

### 2.1 协议复用

手机 daemon 复用 `daemonrpc` 的方法集（与 blade ln 电脑 daemon 同构）：

| 方法 | 用途 |
|---|---|
| `execute_command` | exec shell 命令，回 stdout/stderr/退出码 |
| `read_file` / `list_dir` / `path_info` | 文件读/目录/元信息 |
| `begin/write_file_chunk/commit/abort` | 文件写（分块） |
| `prepare_execution` / `cancel_execution` | 执行生命周期 |

### 2.2 PRoot 执行环境（核心新增）

手机 App 内置一个 PRoot Linux rootfs，作为「统一执行环境」：

- **简单 Linux 命令**（ls/cat/grep/脚本/编译）：直接在 PRoot 里 `exec`，结果回传。**不碰 adb/Shizuku**。
- **文件读写**：PRoot 的文件系统即沙盒可见的文件视野，`read_file`/`list_dir`/`write` 直接落 PRoot。
- PRoot 里可以装 adb 客户端（普通 Linux 程序），但那是**给"真 adbd 模式"用的 adb 客户端**，不是必须。

**边界（必须写清）**：PRoot 是用户态 Linux，它**不能直接操控 Android 系统**（装 App、截屏、注入输入
都需要系统权限）。所以：

- 简单 Linux 命令 → PRoot 直接做（无系统权限需求）。
- 需要系统权限（装 App、am/logcat 读系统、截屏）→ 走第 2.3 的双通道。

### 2.3 双通道执行系统级命令

命令需要触碰 Android 系统时，按 App 里选择的模式：

| 模式 | 执行方式 | 配对负担 |
|---|---|---|
| Shizuku（默认） | Shizuku 拉起 shell uid 服务，直接 `Runtime.exec(shellCmd)` | **免配对**，一次授权 |
| 真 adbd | libadb 连本机 adbd，`openStream("shell:<cmd>")` | **仍需配对**：无线调试需 6 位码 TLS 配对，或 USB `adb tcpip` 授权过的 key |

两条通道对上层暴露同一契约：`exec(shellCmd) -> (stdout, stderr, exit_code)`。

> **注意（必须认清）**：真 adbd 模式下的 `libadb openStream("shell:...")` 连接的是本机 adbd，
> **配对是绕过不掉的**——adbd 的鉴权是系统强制的。这与 Shizuku 截然不同：Shizuku 不经过 adbd，
> 所以免配对。真 adbd 模式唯一比 Shizuku 多的是「标准 adb 协议生态」（scrcpy/Appium 等），
> 而在本方案「命令走 shell」的架构下这些用不上。
>
> **模式策略**：默认走 Shizuku（免配对，覆盖绝大多数用户）；真 adbd 作为「高级用户可选」通道保留，
> 但配对体验也要做顺（见 2.4 配对体验设计）。

### 2.4 配对体验设计（真 adbd 通道）

真 adbd 模式下「配对」是绕不开的，体验的核心矛盾是：**配对码是临时的（一离开设置页就过期），
用户必须同时「看码 + 输码」**。解法对标 dsh-Go 的方案，让用户**全程不离开系统无线调试页**：

**完整流程：**
```
用户点「连接」
  → 自动 mDNS 发现配对端口（1-2 秒，无感，不手抄端口）
  → 发一条悬浮通知：
     标题「无线调试配对」
     内容「请到 设置→开发者选项→无线调试→使用配对码配对设备 拿到 6 位码」
     按钮1「输入配对码」（RemoteInput：下拉通知直接输码）
     按钮2「去开启无线调试」（跳转设置页，万一还没开）
  → 用户停留在无线调试页，看到 6 位码
  → 下拉通知 → 输码 → 确定
  → App 后台自动 pair() → 结果通知「配对成功，正在连接…」→ 自动连隧道
  → 后续永远免配（AdbKeyStore 持久化 key，配一次以后直接连）
```

**四个关键体验点：**

| 体验点 | 做法 | 解决的问题 |
|---|---|---|
| 端口自动发现 | mDNS 监听 `_adb-tls-pairing` / `_adb-tls-connect` | 不用手抄随机端口 |
| 输码在通知栏 | `RemoteInput`，不在 App 内弹框 | 不切 App，配对码不过期 |
| key 持久化 | `AdbKeyStore` 存 RSA key + 证书 | 配一次，以后免配 |
| 结果通知反馈 | 配对结果用通知展示，附「回到 App」入口 | 不用切回 App 看结果 |

**对比（为何不用 App 内弹框）：**
- App 内弹框输码 → 用户要切回 App，临时配对码已经过期 → 配对失败。
- 通知栏输码 → 用户留在无线调试页看码，下拉通知输码，码有效。

## 3. 沙盒侧命令

### 3.1 `blade remote-mobile` CLI

与 `blade remote-computer` 同构：

```
blade remote-mobile list                     # 有哪些手机、哪台在线
blade remote-mobile exec <手机> -- <命令>      # 执行 shell 命令
blade remote-mobile ls <手机> [路径]
blade remote-mobile cat <手机> <路径>
blade remote-mobile write <手机> <路径>
blade remote-mobile push <手机> <本地> <远端>
blade remote-mobile pull <手机> <远端> <本地>
```

命令是 shell，所以「开发测试 App」用 `exec -- pm install xxx.apk`、`exec -- logcat`、`exec -- am start ...`。

### 3.2 后端路由

复用 blade ln 的 daemon 路由（按 serial 找到对应 daemon 连接，转发 daemonrpc）。手机 daemon 连上后
就是"又一台 ln 设备"，后端无需区分手机/电脑。

## 4. 移除 mobiled

- 不再注入 `blade-mobiled` 二进制到沙盒。
- 手机能力完全由手机 App daemon + PRoot 承载。
- 沙盒侧仅保留 `blade remote-mobile` CLI + daemon 路由。

## 5. 关键决策与取舍

1. **放弃标准 adb 协议**：命令是 shell（`pm install` 等），不是 adb 协议。理由：shell 命令全覆盖
   「开发测试 App」需求，且让 Shizuku 免配对路径成为主路径。
2. **PRoot 做统一执行环境**：让"简单 Linux 操作"走零权限路径，只有真需要系统权限才走 Shizuku/adbd。
3. **手机连上 = daemon 连上**：不再有 adbd touch 状态，「在线」判断和 blade ln 完全一致。
4. **复用 blade ln 全套**：daemon 协议、CLI、后端路由、文件 push/pull，尽可能照搬，不新造。

## 6. 画面机制（后续）

命令 + 文件打通之后再做，但方向已定，避免届时重蹈 adb 依赖：

**废弃旧 remote-adb 的「adb push scrcpy-server + adb reverse + adb shell app_process」链路。**
那条链路的每一环都依赖 adb 透传，而本方案的手机是「proot daemon 节点」，沙盒根本无从 adb 到达手机。

**改为手机 App 内置 MediaProjection 采集**（对标 dsh-Go 的 `IPrivilegedDisplay` / `PrivilegedDisplayCore`）：

- 手机 App 用 MediaProjection 拿屏幕（无需 adb、无需 scrcpy-server，但需用户一次性授权）。
- MediaCodec 硬编码 H.264。
- 通过手机 daemon 的 websocket 通道，以「流式方法」（如 `screen_stream` 帧）发给后端/浏览器。
- 画面、命令、文件共用同一条 daemon 连接——与「手机 = daemon 节点」彻底统一。

**去留**：`mobiled` 的 `rtc`/`capture`/`scrcpy`/`whep` 等代码在新方案中**冻结**，等手机内置 MediaProjection
推流落地后删除。它们不依赖于「命令 + 文件打通」，不作为当前阻塞项。

## 7. 不做什么

- 不做标准 adb 协议透传（`adb install` 原样不可用，改用 `pm install`）。
- 不做 dsh-Go 式屏幕操控引擎（虚拟屏/控件树/输入注入）。
- 第一版不做画面推流/截屏（后续按需，见第 6 节「画面机制」）。
- 不做 mobiled 注入、不做 mDNS/TLS 配对那一套旧 remote-adb 逻辑。
