# 需求文档：remote-mobile（手机作为 blade 远程执行端点）

## 简介

让手机成为「又一台 blade 远程设备」，与 `blade remote-computer`（ln）完全一致：手机 App 内置一个
daemon，主动连到 Blade 后端；沙盒用 `blade remote-mobile` 命令对手机发 shell/文件命令。核心区别在于
**不再追求"标准 adb 协议"**，而是把命令 `exec` 到手机的 Linux 环境（PRoot）里执行，只有需要触碰
Android 系统时（装 App、截屏等）才按用户选择的模式（Shizuku / 真 adbd）执行。

**取代旧方案**：此前的 `remote-adb`（手机 App 翻译 adb 动词 + mDNS/TLS 配对）作废，因为它在
"想要标准 adb 命令"和"不想配对"之间自相矛盾，且引入了 mobiled 注入这一整层复杂度。

## 需求

### 需求 1 - 手机 = blade ln 型设备，daemon 主动连服务端

**用户故事：** 作为系统，我想要手机 App 内置的 daemon 主动连到 Blade 后端，以便沙盒能像
`blade remote-computer` 一样对它发命令。

#### 验收标准

1. 手机 App 启动后，daemon 主动建立到后端的连接，注册为一台可用设备（带 serial 作为槽键）。
2. 「手机是否连上」的判据 **完全等同 daemon 是否连上**，不再有 adb/adbd 那一层状态。
3. 手机 daemon 复用 `daemonrpc` 协议（`execute_command` / `read_file` / `list_dir` / 文件写，等），
   与 blade ln 的电脑侧 daemon 同构。

### 需求 2 - 沙盒命令统一为 `blade remote-mobile exec`

**用户故事：** 作为沙盒里的智能体，我想要用 `blade remote-mobile exec <手机> -- <shell 命令>` 操作手机，
以便沿用 `blade remote-computer` 的使用习惯。

#### 验收标准

1. `blade remote-mobile list` / `exec` 等子命令形态与 `blade remote-computer` 一致。
2. `exec` 的命令是 **shell 命令**（`pm install`、`am start`、`logcat`、`ls`、`cat`…），不是标准 adb 协议。
3. 结果回传 stdout / stderr / 退出码，与 ln 一致。

### 需求 3 - PRoot 作为手机侧统一执行环境

**用户故事：** 作为系统，我想要手机 App 内置一个 PRoot Linux 环境，以便「简单 Linux 命令」直接在
PRoot 里执行，完全不依赖 adb/Shizuku。

#### 验收标准

1. PRoot 环境内可执行普通 Linux 命令（`ls` / `cat` / `grep` / 脚本 / 编译等），结果回传。
2. 这些简单命令**不触发** adb 或 Shizuku，直接在 PRoot 内完成。
3. PRoot 提供沙盒可见的文件读写（`read_file` / `list_dir` / `write` / `push` / `pull`）。

### 需求 4 - 触碰 Android 系统时按模式选择通道

**用户故事：** 作为手机用户，我想要在 App 里选择「Shizuku」或「真 adbd 已开启」两种模式，以便
需要安装 App、截屏等系统级操作时，按我的授权情况执行。

#### 验收标准

1. 手机 App 提供「Shizuku」/「真 adbd」两种执行模式的选择。
2. Shizuku 模式下，系统级操作通过 Shizuku 拿 shell uid 执行，**免配对**。
3. 真 adbd 模式下，系统级操作走真 adb（连本机 adbd），此时**仍需配对**（无线调试 6 位码 TLS，或 USB `adb tcpip` 授权过的 key）；第一版可作为可选/后置通道。
4. 模式的「判断手机是否连上」不依赖 adbd 状态，只依赖 daemon 是否连上。

### 需求 5 - 移除 mobiled 注入

**用户故事：** 作为运维，我不想要每次为手机能力单独注入一个 mobiled 二进制，以便减少组件与状态。

#### 验收标准

1. 不再向沙盒注入 `blade-mobiled` 二进制。
2. 手机能力完全由手机 App 内置 daemon + PRoot 承载，沙盒侧仅保留 `blade remote-mobile` 命令与
   后端已有的 daemon 路由。

## 非目标（本需求明确不做）

- 不做标准 adb 协议透传（不追求沙盒里能敲 `adb install` 原样命令）。
- 不做 dsh-Go 式的「虚拟屏 + 控件树 + 输入注入」引擎（那是屏幕操控，不是本需求的远程 exec）。
- 第一版不做多手机复杂调度之外的能力（截屏/画面推流留待后续）。
