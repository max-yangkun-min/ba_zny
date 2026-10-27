# 个人助手与 Blade Agent macOS 签名试用包

本次复用 PA 与 Blade Agent 各自的 Electron 主进程、隔离存储、浏览器登录与共享 DaemonManager，在本机生成 Apple Silicon macOS DMG。现有 Windows 打包命令不变；`pack --mac` 显式选择 macOS ARM64，资源名使用现有运行时已经识别的 `blade`，避免把 Windows daemon 装进 macOS 包。

macOS daemon 从同一 checkout 使用 CGO 构建，以保留 CoreGraphics 窗口能力。Electron、Helper 和内置 daemon 统一用本机 Developer ID 签名，开启 hardened runtime，只额外声明 V8 JIT 所需 entitlement；不导出私钥、不修改钥匙串权限。打包要求真实签名，缺少可用身份时失败，不将未签名包当成签名成品交付。

本次不发布下载站、不增加自动更新渠道、不承诺 Intel Mac 支持。现有开机启动和安装包自动更新仍限 Windows；macOS 包先验证启动、窗口和签名，配对、屏幕录制与真实业务操作另行如实记录。Developer ID 签名不等于 Apple 公证；仅在可用公证凭据和提交成功的证据齐备后宣称已公证。

验证包括两个客户端的编译和已有测试、Darwin ARM64 daemon 编译、应用及内置二进制的 codesign 验证、DMG 完整性检查与本机启动。验收证据随实际执行补充。

后台 Codex daemon 位于 macOS Background 会话，无法将登录钥匙串身份视为有效，而用户的交互终端可正常识别；证书和私钥本身有效。此次本机签名通过临时 GUI LaunchAgent 执行，任务完成即卸载，不导出私钥、不改证书信任或 ACL。复现时先比较后台和交互终端的 `security find-identity -v -p codesigning` 结果，不把 0 个有效身份直接当作钥匙串锁定。

## 2026-10-27 本机验证

- PA：`pnpm --filter @agent/personal-agent-desktop run pack --mac` 成功；编译通过，已有测试 25/25。
- BA：`pnpm --filter @agent/desktop run pack --mac` 成功；typecheck 通过，已有测试 36/36。
- 两款 `.app` 均通过 `codesign --verify --deep --strict`；内置 `blade` 与 DMG 的签名也分别验证，Team ID 均为 `366ADQ28F6`，均含 Apple 时间戳。
- 两个 DMG 均通过 `hdiutil verify`。PA 为 102931246 字节，SHA-256 `250887c7f2414fe45c8d1b12d42a47d483d687720f44f08b5ff002e12d3b0e30`；BA 为 103590842 字节，SHA-256 `60f1fe0bda79e57daa4b998beb8252170b1beb23d6f34c08793842e4cc4cbce0`。两者版本均为本次本地试用的 `0.2.2`。
- 两款已签名应用均在本机启动，PA 显示登录入口，BA 显示登录流程；未代用户完成账号授权，未验证业务配对、屏幕录制或覆盖升级。
- 构建日志明确跳过 Apple 公证（未提供公证凭据）。未发布下载站，未重跑 Windows 打包或 Windows 实机验收；原 Windows 入口与配置行为保留。
- 临时 GUI LaunchAgent 退出码为 0，完成后已卸载。
