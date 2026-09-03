# Blade Agent 集成 Roam（第一版）

## 目标

在 Blade 设置页的设备列表中，为在线设备提供 Roam 入口。用户在 B 电脑点击按钮后，A 电脑上的 Blade daemon 负责安装/启动独立的 Roam Node；B 浏览器再打开 A 的 Roam 控制台。

## 拓扑

```text
安装 / 启动 / 状态：B 浏览器 → Blade Web/Server → WSS → A: Blade daemon
访问控制台：      B 浏览器 ──同局域网直连──→ A: Roam Node (0.0.0.0:13579)
```

第一版**不做** Hub 隧道，也不做 Blade 侧代理：Roam 监听 `0.0.0.0`，状态接口回报 A 自己探测到的局域网地址，B 直连。代价是两台电脑必须在同一局域网，且 Roam 控制台对局域网可见——门由 Roam 自己的登录把。跨网段访问和 Blade 鉴权代理见 #2260。

每台设备保持独立的 `~/.roam`、会话、插件和工作目录。

## 第一版范围

- 设置页增加设备级 Roam 按钮和状态文案；Windows 电脑不显示入口（命令是 POSIX shell，在 PowerShell 下必然失败）。
- 增加 `status/install/start/stop/uninstall` 的受控服务端接口，都复用 daemon 所有权校验。
- 命令失败（含超时）必须变成 API 错误：`execute_command` 的外层 RPC 只表示送达，真实结果在 `exit_code` 上。
- 前端不自己拼访问地址，一律用状态接口回报的 `url`。
- 免登录 ticket、自动升级和 Windows 支持后续实现。
- 第一版仍执行上游 `install.sh`（联网部署）。内置资产 + SHA-256 校验见 #2258，离线部署在此之前装不了 Roam。

## 不能做

- 不在前端保存 Roam 密码、enrollment token 或 node token。
- 不把 Roam 源码复制进 Blade（Roam 使用 AGPLv3）。
- 不把 Roam 端口映射到公网；`0.0.0.0` 的暴露范围仅限局域网。

## 接口草案

```text
GET  /api/daemon/instances/{id}/roam/status      # installed / running / version / url
POST /api/daemon/instances/{id}/roam/install
POST /api/daemon/instances/{id}/roam/start
POST /api/daemon/instances/{id}/roam/stop
POST /api/daemon/instances/{id}/roam/uninstall
```

接口必须复用现有 daemon 所有权校验和 Blade 鉴权。安装/启动是幂等操作；并发请求返回同一个任务状态。

## 验收

1. A 在线且已安装 Roam 时，B 点击按钮能打开 A 的 Roam 页面。
2. A、B 在同一局域网时，B 打开的是 A 上的 Roam，而不是 B 自己的 `127.0.0.1`。
3. A 离线、Roam 未安装、启动失败时，前端显示可理解的业务错误。
4. A/B 两台设备的 node、cookie、会话和文件不可串用。
5. Windows 电脑上不出现 Roam 入口。

