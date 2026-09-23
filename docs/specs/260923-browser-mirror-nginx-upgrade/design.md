# Bundled Nginx 的浏览器镜像升级转发

关联 #1286。浏览器镜像 WebSocket 使用 `/api/sessions/{id}/browser/stream`，会落入 bundled Nginx 的 `/api/` location。两个部署模式此前只在 `/socket.io/` 转发 Upgrade，浏览器镜像的握手无法到达后端。

在 `cluster_mode` 和 `mess_mode` 的 `/api/` location 传递客户端 Upgrade，并用独立的 `$api_connection_upgrade` 映射仅在 Upgrade 存在时写 `Connection: upgrade`。普通 API 请求不附加 `Connection: close`，避免改变常规 HTTP 连接复用。内部 `/api/internal/` 拒绝规则、后端分流与鉴权不变。

验证两个配置的 `nginx -t`；合并后部署者需重载所用模式的 Nginx 配置，再用浏览器镜像面板验证 101 握手和画面帧。本 PR 不执行部署。
