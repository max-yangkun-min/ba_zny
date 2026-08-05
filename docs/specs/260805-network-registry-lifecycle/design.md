# 包源随网络环境自动配置设计

## 架构概览

网络状态分成两个不同生命周期：

- `current`：每小时更新，供 `PromptBuilder` 告诉智能体当前网络状态。
- `startup`：首次探测后写入一次，供所有沙盒和发布容器选择包源。

`build_sandbox_config` 继续接收明确的 `NetworkEnv`，但所有生产调用方都传入
`NetworkEnvMonitor.startup`，避免隐藏的模块级全局状态。直接使用 `Engine`、尚未启动
monitor 时保守返回 `OFFLINE`；Server lifespan 会先完成探测，再启动任何可能使用沙盒的任务。

## 包源决策表

| startup 网络 | pip | npm | `SANDBOX_*` 作用 |
|---|---|---|---|
| `china` | 清华 PyPI | npmmirror | 忽略 |
| `international` | PyPI 官方 | npm 官方 | 忽略 |
| `offline` | 配置值或空 | 配置值或空 | 离线本地源 |

## 存量容器覆盖

Docker 容器的创建环境不可修改，但 `docker exec` 可以为新进程追加或覆盖环境变量。
`DockerSandboxProvider` 已持有按启动快照解析后的 `SandboxConfig`，执行层只需要把其中的
固定值加入三条命令链：

1. 前台流式和非流式执行共同经过 `_exec_stream_internal`。
2. 后台任务经过 `start_background`。
3. 沙盒内部 daemon 加速经过 `_execute_with_daemon`。

合并顺序固定为：平台包源在前，调用方环境在后。调用方可以对单次命令覆盖默认源。
Skill 命令复用相同的 Bash 执行链，不增加独立入口。

离线且未配置本地源时没有可注入的目标值；这一状态不承诺清除旧容器内的变量，也不承诺
依赖安装可用。产品盒子的离线部署应由 `SANDBOX_*` 提供本机 Nexus。

## 启动时序

`NetworkEnvMonitor.start()` 移到 lifespan 中所有后台 `create_task` 之前。这样 agent board
恢复、调度器和请求处理都不能在 `startup` 快照建立前创建或使用沙盒。

## 安全与兼容性

- 只为 HTTP pip 源设置 `PIP_TRUSTED_HOST`；HTTPS exec 显式传入空值，清除存量容器
  可能继承的旧 trusted-host 配置并继续验证 TLS。
- 不新增联网请求或 registry 探测。
- 在线环境的自定义依赖源检查直接跳过，避免探测已经被忽略的旧 `SANDBOX_*`；离线环境
  继续检查实际启用的本地源。
- 在线环境不再支持强制私有源，这是 D-01 明确接受的破坏性变更。
- 不修改远程 daemon runtime；其运行环境仍由用户管理。
- 不升级已经发布并运行的应用容器，新发布容器自然使用启动快照。

## 测试策略

- 表驱动覆盖三种网络与空/非空配置的决策矩阵。
- 验证 `startup` 快照冻结而 `current` 可以变化。
- 验证 HTTP/HTTPS 的 `PIP_TRUSTED_HOST` 差异。
- 验证前台、后台、sandbox daemon 三个合并点及调用方覆盖优先级。
- 验证网络首次探测先于启动恢复任务。
