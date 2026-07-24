# 技术设计

## 架构概览

```mermaid
sequenceDiagram
    participant Web as Blade Agent Web
    participant Agent as Blade Agent Server
    participant OAuth as Blade OAuth 配置中心

    Web->>Agent: GET /api/users/me/config/logos
    Agent->>OAuth: GET /api/v1/config/me（当前用户令牌）
    OAuth-->>Agent: 最终生效 KV
    Agent-->>Web: { key, value }
    Web->>Web: 校验 URL 数组并渲染
    Note over Web: 任一步失败则使用系统默认 Logo
```

## API 设计

新增 `GET /api/users/me/config/{key}`。接口复用 Blade Agent 已解析的当前用户身份，
将当前用户令牌转发至 Blade OAuth 的 `/api/v1/config/me`，再从返回的通用对象中选择
请求键。键不存在返回 404，上游不可用或格式错误返回 502/504。

浏览器只访问同源 Blade Agent API，不直接依赖 Blade OAuth 的跨域策略，也不会接触
OAuth 内部地址。

## 前端设计

新增复用组件 `BrandLogos`：

- 使用 `apiFetch` 请求 `logos`，通过 React Query 按用户共享缓存。
- 仅接受非空的 HTTP(S) URL 字符串数组。
- 展开布局按配置顺序并排展示全部 Logo；窄侧栏只展示首个 Logo，避免破坏布局。
- 请求失败、无配置、格式错误和图片全部加载失败时使用当前明暗主题对应的系统 Logo。
- 替换智能助手侧栏、会话页头和应用工厂页头中的重复品牌图片。

## 测试策略

- 后端单元测试覆盖成功取值、缺失键、转发令牌、上游错误与非法响应。
- 前端对 URL 解析纯函数进行单元测试。
- 运行 Python 定向测试、Web 单测、类型检查和构建。
- 启动本地服务后使用 Chrome CLI 验证 `suannneg` 的两个 Logo。

## 安全考虑

- Blade OAuth 内部地址只在服务端使用。
- 只转发当前请求已认证的令牌，不接受客户端指定用户。
- 前端只渲染 `http:` 和 `https:` 图片地址，拒绝脚本及数据 URL。

