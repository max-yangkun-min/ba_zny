# 任务拆解：remote-mobile（手机作为 blade 远程执行端点）

> 取代旧 remote-adb 方案。按依赖顺序拆解，每步独立可验证。
> 每个任务标注落地组件：
> - 📱 **mobile-connector**（手机 App，本方案改动的主战场）
> - 🖥 **blade-cli**（沙盒侧命令 `blade remote-mobile`）
> - 🌐 **后端**（daemon 路由/注册）
> - 🧪 **联调**（真机端到端）

## 组件归属总览

| 组件 | 改动量 | 说明 |
|---|---|---|
| 📱 mobile-connector | **最大** | PRoot 环境、daemon、双通道执行器、UI 模式选择，全在这里 |
| 🖥 blade-cli | 中 | 新增 `remote-mobile` 子命令（形态对齐 remote-computer） |
| 🌐 后端 | 小 | 复用 daemon 路由，手机 daemon 当"又一台 ln 设备"，基本无需新代码 |
| 🧪 联调 | — | 真机验证 |

---

## 阶段 0：PRoot rootfs 与执行环境（📱 全在 mobile-connector）

- [ ] **T0.1** 确定 PRoot rootfs 来源（复用 Termux rootfs / 自建最小 rootfs），确定 Android 上拉起 proot 的方式。**📱**
- [ ] **T0.2** App 内集成 PRoot，能启动 Linux 环境并 `exec` 简单命令（`ls`/`cat`）回传。**📱**
- [ ] **T0.3** PRoot 内文件读写（`read_file`/`list_dir`/`write`）映射到 daemon 文件视野。**📱**

## 阶段 1：手机 daemon 接入（📱 mobile-connector）

- [ ] **T1.1** 手机 App 内置 daemon，复用 `daemonrpc` 协议，主动连后端并注册（serial 为槽键）。**📱**
- [ ] **T1.2** `execute_command` 落到 PRoot exec，`read_file`/`list_dir`/`write` 落到 PRoot 文件。**📱**
- [ ] **T1.3** 「手机是否连上」= daemon 连接状态，与 adbd 完全解耦。**📱**

## 阶段 2：双通道执行系统级命令（📱 mobile-connector）

- [ ] **T2.1** Shizuku 模式：`ShizukuStarter` 拉起 shell uid 服务，`exec` 系统级 shell（`pm install`/`am start`/`logcat`）。**📱**
- [ ] **T2.2** 真 adbd 模式：libadb 连本机 adbd，`openStream("shell:<cmd>")` 执行系统级命令。**仍需配对（无线调试 6 位码 TLS，或 USB tcpip 授权 key）；第一版可作为可选/后置通道。📱**
- [ ] **T2.3** 统一契约 `exec(shellCmd) -> (stdout, stderr, exit_code)`，上层不感知用哪条通道。**📱**
- [ ] **T2.4** 手机 App UI 提供「Shizuku / 真 adbd」模式选择与状态展示。**📱**

## 阶段 3：沙盒侧 CLI 与后端路由（🖥 + 🌐 + 部分 📱）

- [ ] **T3.1** `blade remote-mobile` CLI（list/exec/ls/cat/write/push/pull），形态与 `remote-computer` 一致。**🖥**
- [ ] **T3.2** 后端复用 daemon 路由，手机 daemon 连接视为"又一台 ln 设备"，无需区分。**🌐（基本零改动）**
- [ ] **T3.3** 移除 mobiled 注入（`blade-mobiled` 不再下发沙盒）。**🌐**

## 阶段 4：联调与验收（🧪）

- [ ] **T4.1** 真机：`blade remote-mobile exec -- ls`（PRoot 直接执行，无 adb）。**🧪**
- [ ] **T4.2** 真机：Shizuku 模式 `exec -- pm install xxx.apk`、`exec -- logcat`。**🧪**
- [ ] **T4.3** 真机：真 adbd 模式（用户开无线调试）`exec -- pm install xxx.apk`。**🧪**
- [ ] **T4.4** 文件 push/pull 往返验证。**🧪**

## 依赖关系

```
T0.*（📱 PRoot）→ T1.*（📱 daemon）→ T2.*（📱 双通道）→ T3.*（🖥/🌐）→ T4.*（🧪）
```

- T1.2 依赖 T0.2（daemon 执行要落到 PRoot）。
- T2.* 依赖 T1.*（双通道是 daemon 执行系统级命令的扩展）。
- T3.* 依赖 T2.*（CLI 发命令，手机端要能接）。

## 关键提示

- **阶段 0-2 的几乎所有代码改动都在 `mobile-connector/`（手机 App）里**。
- 沙盒侧（blade-cli）到阶段 3 才动，且只是照搬 remote-computer 加一个 `remote-mobile` 子命令。
- 后端基本零改动，仅移除 mobiled 注入。
