# 实现反思

## 与设计的偏差

- **command 超时从 30s 调整为 25s**：blade CLI 的 HTTP 客户端超时是 30s，server 必须先于
  CLI 超时返回 504，否则 CLI 报网络错误而不是超时语义。
- **新增 `binding_changed` 错误码**：设计中"接管取消 in-flight"未指定错误码，实现时发现
  `stopped_by_user` 语义不准（接管不是用户主动停止），单列一个码。
- **bind/register/open 协议加 url/title 字段**：status 要展示绑定页面信息，只有插件知道
  tab 的 url/title，必须随绑定消息上报。

## 实现中发现的坑

- **TestClient 跨事件循环限制**：starlette TestClient 给每个 REST 请求和 WebSocket 会话
  各开独立事件循环，REST handler 里 `await websocket.send_json()` 会跨循环失败
  （生产 uvicorn 单循环无此问题）。REST↔WS 全链路只能在真实 uvicorn 上验证
  （本次用模拟插件脚本 + 真实 server + 真实 CLI 二进制做了 E2E）。
- **release dockerignore 是白名单**：新顶层目录必须显式放行 + Dockerfile COPY，
  否则静默缺失。
- **设计审查的价值点**：Codex 审出的三个阻塞（unbound 路由错连接、接管不取消 in-flight、
  鉴权失败静默重连）都是多实例/异常路径，单实例 happy path 测试发现不了。

## 后续可做（不在本次范围）

- 真实 Chrome 加载插件的端到端验证（需要人工或 Chrome for Testing 自动化）
- 一个会话控制多个 tab
- 截断提示文案中文化（accessibility-tree.js）
- 插件自动更新机制
