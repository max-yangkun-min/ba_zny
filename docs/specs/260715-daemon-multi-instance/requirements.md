# 需求文档：Daemon 多实例 + Session Runtime 绑定

## 简介

将 daemon 从单实例全局开关升级为多实例自动注册，每个 session 创建时绑定具体的运行时（sandbox 或某个 daemon 实例），后续操作锁定在该运行时执行。

## 需求

### R-01 多 Daemon 实例

- 一个用户可有多个 daemon 实例（MacBook + 工作站 + 云开发机）
- daemon 启动时自动注册，按 `(user_id, machine_id)` 去重
- machine_id = `sha256(hostname | os_username | MACs)[:12]`，同一机器同一 OS 用户始终相同
- 前端设置页自动显示已注册的 daemon 列表（只读），支持改名和删除离线实例

### R-02 Session Runtime 绑定

- session 创建时绑定 `runtime_type`（sandbox/daemon）+ `daemon_id`
- 绑定不可变，后续 `_create_sandbox_provider` 按记录选 provider
- 旧 session（无记录）视为 sandbox
- 默认运行时由用户偏好 `runtime.default` 决定

### R-03 断线处理

- daemon 断线时，绑定该 daemon 的 session 工具调用抛 `DaemonOfflineError`
- 不回退到 sandbox
- daemon 重连后自动恢复

### R-04 离线检查

- 新建 session 时如果选中的 daemon 离线，返回 409 拒绝创建

### R-05 路径由 daemon 报告

- session 创建时调 daemon `init_session` RPC，daemon 创建工作目录并返回真实绝对路径
- server 不做路径拼接，不对远程路径调 `Path()`
- 支持跨平台（Windows daemon 路径在 Mac/Linux server 上正确处理）
