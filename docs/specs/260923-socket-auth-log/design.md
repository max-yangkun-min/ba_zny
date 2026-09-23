# Socket.IO 凭据不进入查询字符串

## 问题

`agent-client` 同时把 token 放进 Socket.IO 的 `query` 和 `auth`。前者出现在 polling 与 websocket URL，可能被 nginx 默认错误日志和代理层请求日志记录；后者已被 Python Socket.IO `connect` 的 `extract_socket_token` 消费。`query` 是多余且有泄露风险的副本。

## 设计

SDK 仅通过 Socket.IO `auth` payload 发送 token。对于函数形式的 token，保留每次连接通过回调读取最新值的行为。Python 端原有 `auth` 与 cookie 取凭据路径不变，不增加版本握手。主分支的 nginx、Go 和 Python 结构化访问日志已只记录不带查询参数的路径及不带路径和查询的 Referer 来源；SDK URL 不含 token 还能覆盖 nginx 内置错误日志的请求行。

## 验证

SDK 回归检查 polling 与 websocket 两种 transport 的连接选项不含 token query，静态 token 和重连动态 token 均进入 auth。运行 agent-client 测试、类型检查，并核对服务端 `extract_socket_token` 的既有 auth 取值路径。
