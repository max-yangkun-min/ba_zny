# Blade Agent 集成 Roam（第一版）

## 目标

在 Blade 设置页的设备列表中，为在线设备提供 Roam 入口。用户在 B 电脑点击按钮后，A 电脑上的 Blade daemon 负责安装/启动独立的 Roam Node；A 通过出站隧道连接 Roam Hub，B 浏览器通过 Blade 页面访问 A 的 Roam 控制台。

## 拓扑

```text
B 浏览器 → Blade Web/Server → Roam Hub ← WSS 出站隧道 ← A: Blade daemon + Roam Node
```

每台设备保持独立的 `~/.roam`、会话、插件和工作目录。Blade 的 `daemonId` 与 Roam 的 `nodeId` 由服务端保存映射。

## 第一版范围

- 设置页增加设备级 Roam 按钮和状态文案。
- 增加 `status/install/start` 的受控服务端接口。
- daemon 只允许使用服务端选择的、带 SHA-256 校验的 Roam 二进制；不执行前端传入的任意安装脚本。
- Roam Hub 作为独立 sidecar 运行，Blade 不复制 Roam 的 Hub 隧道协议。
- B 端先通过 Blade 代理到 Hub 的指定节点；免登录 ticket、自动升级和 Windows 支持后续实现。

## 不能做

- 不把 Roam 端口直接暴露给浏览器或监听到 `0.0.0.0`。
- 不在前端保存 Roam 密码、enrollment token 或 node token。
- 不把 Roam 源码复制进 Blade（Roam 使用 AGPLv3）。
- 不依赖公网下载作为离线部署的唯一来源；正式镜像需携带受支持架构的安装包。

## 接口草案

```text
GET  /api/daemon/instances/{id}/roam/status
POST /api/daemon/instances/{id}/roam/install
POST /api/daemon/instances/{id}/roam/start
GET  /roam/{id}/*path   # 仅代理到已绑定的 Roam node
```

接口必须复用现有 daemon 所有权校验和 Blade 鉴权。安装/启动是幂等操作；并发请求返回同一个任务状态。

## 验收

1. A 在线且已安装 Roam 时，B 点击按钮能打开 A 的 Roam 页面。
2. A 无公网入站端口时，仍能通过 Hub 被 B 控制。
3. A 离线、Roam 未安装、启动失败时，前端显示可理解的业务错误。
4. A/B 两台设备的 node、cookie、会话和文件不可串用。

