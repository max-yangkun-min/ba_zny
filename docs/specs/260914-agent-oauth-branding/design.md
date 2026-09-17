# 技术设计

## 架构概览

```mermaid
flowchart LR
  O[Blade OAuth Public Config API] --> S[OAuth Go SDK 0.4.22]
  S --> C[Agent Go Public Config Handler]
  C --> P[前端 Public Config 查询]
  P --> V[Agent 外观适配器]
  C --> A[按 Key 的同源资源代理]
  A --> V
```

OAuth 负责 Schema 可见性、`branding.*` 默认值与 `agent.*` 覆盖。Agent Go 网关只
区分普通 JSON 值和资源引用，不解释具体 Key。前端通用查询保留完整 Manifest，外观
适配器再解释当前界面使用的配置。

## API 设计

- `GET /api/config/public`：返回 `{version, values, assets}`，响应禁止缓存。
- `GET /api/config/public/assets/{key}?v=<asset-id>`：代理当前 Manifest 中对应 Key 的托管资源。
- 既有 `GET /api/config`：继续返回 Agent 本地运行配置，不并入 OAuth 投影。

下发给浏览器的资源引用只包含 `url`。托管资源 ID 被改写为 Agent 同源 URL；安全的
Agent 内置绝对路径原样保留；外部 URL 和 OAuth 自身资源路径不下发。

旧 `/api/branding`、`/api/branding/logo` 和 `/api/branding/favicon` 随本功能尚未合并的
实现直接退出，不保留并行兼容路径。

## 后端状态与失败处理

Go handler 是公开配置元数据的唯一远程读取者。每个进程只允许一个刷新请求，刷新
超时为 2 秒，成功结果缓存 30 秒。刷新期间或首次刷新失败时返回 `503` 和
`Retry-After`，供前端短重试；存在成功缓存时继续返回缓存并在后续请求重试上游。
未配置 OAuth 客户端时返回版本为 1 的空 Manifest。

资源请求先按 Key 查询同一份 Manifest，再校验可选版本参数，避免调用者使用任意
asset ID。资源经 OAuth 内部接口流式转发，限制为 10 MiB、8 个并发流和 30 秒写超时。
带版本的 URL 使用长期不可变缓存；无版本请求禁止缓存。

## 前端状态

`usePublicConfig` 是 OAuth 公开配置的唯一读取入口，只校验 Manifest 结构并保留未知
Key。`useAgentAppearance` 从 Manifest 派生现有界面需要的字段。默认值、主题白名单和
安全同源 URL 检查只存在于外观适配层。查询无论成功或失败都按 30 秒间隔重校验，
让已打开页面能看到管理员后续修改；后台标签页不轮询。

Logo 展示保留旧用户 `logos`：默认服务 Logo 不与旧 Logo 重复展示；自定义服务 Logo
位于联合品牌首位。失败集合按当前配置标识隔离，配置更新后自动恢复尝试。用户已保存
的明暗选择继续优先于配置主题。当名称已自定义但没有可用的自定义 Logo 时，使用内置
图标与动态文字组合，不显示包含固定 Blade 字样的内置 wordmark。名称与自定义 Logo
同时配置时，首页、顶部栏和展开侧栏在 Logo 旁保留动态名称；收起侧栏仍只显示图标。

## 安全与性能

- 前端通过 `BladeClient` 的 `apiFetch` 访问 Agent，不直接访问 OAuth。
- OAuth service key 只存在于 Go 后端。
- 所有代理资源设置 `nosniff` 与 sandbox CSP，不能获得 Agent 同源脚本权限。
- OAuth 调用和资源传输均在 Go 内完成；Python 只声明 OpenAPI，不增加 event loop 负载。
- 配置是可选能力，失败时使用内置外观，不影响离线部署的核心功能。

## 测试策略

- Go 单元测试覆盖未知值/资源 Key、缓存与并发刷新、安全路径、版本校验、ETag、通用 MIME、大小和并发限制。
- 前端单元测试覆盖 Manifest 结构规范化、外观派生、非法 URL/主题、重试和联合品牌矩阵。
- OpenAPI 与 nginx 生成文件测试验证 Go 路由所有权及旧路径退出。
- Web 与浏览器扩展执行类型检查和生产构建，验证共享源码消费者。
