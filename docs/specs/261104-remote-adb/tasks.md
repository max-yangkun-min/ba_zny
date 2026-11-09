# 任务拆解：remote-adb（手机操作代理）

> 按依赖顺序排列，每个任务独立可验证。标注依赖关系。

## 阶段 0：协议与桩（无跨语言依赖，先行）

- [ ] **T0.1** 定义操作意图 JSON schema（`op` / `serial` / `args` / 响应 `ok`/`stdout`/`stderr`/`exit_code`/`error`），落到 `docs/specs/261104-remote-adb/` 或 mobiled 内 protocol 文件。
- [ ] **T0.2** 确认 smux 帧头区分命令流/adbd 流的方案，写最小桩（手机 App 收到命令流回一个固定响应，沙盒能读到）。

## 阶段 1：手机 App 命令分发（Go 层）

- [ ] **T1.1** 在 `mobile/mobile.go` 的 `AcceptStream()` 循环里区分命令流，新增命令分发器骨架（先只支持 `version` + `list_devices` 两个无通道依赖的 op）。
- [ ] **T1.2** 打通 Go 命令分发器 ↔ Kotlin 执行器的 gomobile 桥（空实现先返回 not_supported）。
- [ ] **T1.3** 实现两个无需特权的 op：`version`、`list_devices`（读本机 serial/名称）。

## 阶段 2：Kotlin 双通道执行器

- [ ] **T2.1** 引入 libadb-android 依赖（`com.github.MuntashirAkon:libadb-android` + conscrypt + bouncycastle），移植 dsh-Go 的 `AdbKeyStore`（密钥持久化）。
- [ ] **T2.2** 移植 dsh-Go 的 `AdbStarter`（mDNS 发现 + pair + connect），提供 `AdbExecutor`。
- [ ] **T2.3** 引入 Shizuku 依赖（`dev.rikka.shizuku` api + provider），移植 dsh-Go 的 `ShizukuStarter`，提供 `ShizukuExecutor`。
- [ ] **T2.4** 定义统一接口 `Executor.exec(op, args)`，两个执行器都实现；实现 op 映射表（install/uninstall/shell/push/pull/logcat）。`forward`/`reverse` 返回 not_supported。

## 阶段 3：沙盒侧 `remote-adb` CLI

- [ ] **T3.1** 在 mobiled 内新增 `POST /exec` 端点（复用 auth），把意图经 smux 反向流发给手机 App。
- [ ] **T3.2** 实现 `remote-adb` CLI 主体（argv 解析 → 意图编码 → 调 /exec → stdio/exit code 输出）。
- [ ] **T3.3** 支持 `devices`/`version`/`install`/`uninstall`/`shell`/`push`/`pull`/`logcat` 子命令，`forward`/`reverse` 在 Shizuku 通道下返回 `requires_wireless_debug`（引导开无线调试），整体未支持的子命令返回 `not_supported`。
- [ ] **T3.4** 编进沙盒镜像 + 挂到沙盒 PATH。

## 阶段 4：画面独立推流

- [ ] **T4.1** 手机 App 侧新增抓屏编码（MediaProjection + MediaCodec），走独立通道推送。
- [ ] **T4.2** 沙盒 mobiled 复用 `ScreenSink`/WebRTC 管线接入该流（与命令面解耦）。

## 阶段 5：联调与验收

- [ ] **T5.1** 真实手机端到端：真 adb 通道（无线调试）执行 install/shell/logcat。
- [ ] **T5.2** Shizuku 通道（不开无线调试）执行 install/shell，确认免配对。
- [ ] **T5.3** `forward`/`reverse` 在 Shizuku 通道下返回 `requires_wireless_debug` 的错误文案（引导开无线调试），整体不支持的子命令返回 `not_supported`。
- [ ] **T5.4** 画面独立推流在命令通道断连/重连下仍可用（及反向）。

## 依赖关系

```
T0.* → T1.* → (T2.* ∥ T3.*) → T5.*
                      ↘ T4.* → T5.4
```

- T1.2 依赖 T2.4（需要 Kotlin 执行器接口先定）。
- T3.* 依赖 T1.*（沙盒发意图，手机端要先能响应）。
