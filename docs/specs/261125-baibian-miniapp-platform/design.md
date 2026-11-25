# 技术设计：小程序平台（百变 BA 四期）

需求见 [requirements.md](requirements.md)。设计基线：`feat/baibian-unit-c`（6c4843b91，三期 PR-C，含 PR-A/B）。

## 1. 硬性约定

| 编号 | 约定 |
|---|---|
| M1 | 小程序页面只能经宿主桥接访问平台；`sandbox="allow-scripts"` 与 CSP `connect-src 'none'` 不放宽。 |
| M2 | 宿主一律以当前成员的 `BladeClient` 发请求；令牌、Cookie、完整 URL 都不进入 iframe。 |
| M3 | 开放接口清单只在 Go 定义一处（`ba/internal/pack/permissions.go`），前端从 profile 拿到解析结果，不在 TS 另写一份路径表。 |
| M4 | 小程序只能调用自己在清单 `permissions` 里声明过、且属于开放接口的路由；方法和路径都要匹配。 |
| M5 | 本期开放的 HTTP 接口全部是读取类，唯一例外是 `llm`（POST，但不改变平台数据）；写入只有「页面写自己的记录」，且只写当前成员、本小程序声明的集合。 |
| M6 | 不新增服务端编排；智能体结果仍通过 `pack_records_upsert` 写记录、页面订阅获得。 |

## 2. 开放接口清单（Go）

新文件 `ba/internal/pack/permissions.go`：

```go
type APIRoute struct {
    Method, Pattern string
    Query           []string  // 允许的查询参数
    Response        APIFields // 成功响应字段，递归适用于对象与数组的元素
}
type Permission struct {
    Name   string     // "sessions.read"
    Label  string     // 业务语言，安装预览展示：「读取你的对话列表」
    Note   string     // 可选补充，如「会消耗模型额度」
    Routes []APIRoute // records.write 为空：它是桥接方法，不是透传
}
func Permissions() []Permission
func LookupPermission(name string) (Permission, bool)
```

首批分组（实现时逐个核对真实路径、返回形状和归属，写进接口文档）：

| 分组 | 路由 | 说明 |
|---|---|---|
| `sessions.read` | `GET /api/sessions` | 当前成员的会话列表。允许 limit、offset、solution_id、solution_registry_id、chat_group_id。页面内按标题筛选。 |
| `market.read` | `GET /api/skill-store/catalog`、`GET /api/skills/installed` | 技能商店（允许 limit，带 `install_count`、`is_installed`）与已安装技能 |
| `me.read` | `GET /api/auth/me` | 只用显示名称和头像 |
| `llm` | `POST /api/llm/chat/completions` | 桥接强制 `stream:false`，见 §4 |
| `records.write` | 无 | 开放 `records.upsert/delete` 桥接方法，见 §5 |

路由查询参数由 Go 白名单声明。未声明的参数由桥接在发请求前按名称报错，会话列表不接受 `q` 或旧的 `template_id_prefix`。成员信息视图由宿主固定设置，页面无需传查询参数。

成功响应只交付 Go 清单声明的字段，数组元素也逐项投影。会话列表返回分页信息以及会话 ID、标题、时间、状态和小程序归属。技能列表返回标识、展示信息和安装数据，模型返回 OpenAI 兼容的结果字段及用量。错误响应保留原有状态码和 JSON。

清单 `Manifest` 增加 `Permissions []string \`json:"permissions,omitempty"\``，只对 `kind: miniapp` 有意义：

- 安装/导入校验：未知名字报错「不认识的接口权限：xxx」，重复名字报错；皮肤声明 `permissions` 报错。
- profile 中每个小程序带 `permissions: [{name, label, note, routes}]`（已解析），供 `PackFrame` 传入桥接、供安装预览展示。
- 安装预览与升级：沿用三期的预览接口（`dry_run` 差异），在结果中加入 `permissions` 与相对已安装版本的 `added_permissions`；单位定制「小程序」页签的安装确认里展示，新增项单独标出。

契约测试（Go）：对清单里每条路由，断言它在当前路由表中真实注册（Go 网关或转发到 Python 的保留路由），防止接口改名后清单悬空。

## 3. 桥接：接口调用通道（TS）

`web/packages/agent-client/src/pack-page-bridge.ts` 的 `attachPackPageBridge` 增加选项 `permissions: readonly PackPermission[]`，新方法：

```
api.request { method: "GET"|"POST", path: string, query?: Record<string,string|number|boolean> , body?: unknown }
  → { status: number, data: unknown }      // 2xx 与 4xx 都以 status 返回，不抛
  → error "这个小程序没有使用该接口的权限（需要 sessions.read）"  // 未声明或不在清单
llm.complete { messages, model?, temperature?, max_tokens? }
  → OpenAI 兼容的非流式结果；内部等价于 api.request POST /api/llm/chat/completions，强制 stream:false
```

路径校验（在匹配之前）：必须以 `/api/` 开头；不得包含 `?`、`#`、`..`、`//`、反斜杠、`%2f`/`%5c`（不区分大小写）、控制字符；查询参数只能经 `query` 传，由宿主编码。匹配：按 `/` 分段，`{x}` 匹配单个非空段，方法必须一致。

发起请求：使用 `client` 上已有的通用请求方法（`BladeClient` 带 bearer token；实现时确认方法名），把 `signal` 接到桥接的 `AbortController`，页面关闭即取消。返回体非 JSON 时返回 `{status, data: null}`。请求体大小上限 256 KB，返回体超过 2 MB 时返回错误「返回内容过大」。

频率保护（在桥接内，按页面实例计）：
- 普通接口：令牌桶，每秒 5 次、突发 20 次；超出直接返回「调用太频繁，请稍后再试」，不排队。
- `llm`：同时最多 1 个进行中、每分钟最多 10 次。
- GET 结果缓存 5 秒：相同 `method+path+query` 在 5 秒内复用（含进行中的请求合并）。

接线：`web/apps/web/src/components/pack/PackFrame.tsx` 从 profile 取本小程序的 `permissions` 传入桥接（与 `collections` 一样作为依赖 key）。小程序页面目前只在内置 Web 渲染（三期设计「不在本期：浏览器扩展侧栏、SDK 嵌入方」），桥接实现本身在 SDK，类型从 `@blade-hq/agent-client` 导出。

## 4. 模型调用

`POST /api/llm/chat/completions` 在 Python（`server/src/blade_agent/server/routes/llm.py`），按当前用户解析模型配置。桥接只做非流式调用。对 Python 的影响：每个页面每分钟至多 10 次，单次调用是对上游模型的 IO 等待，不在事件循环中做 CPU 工作；实现时用一个本地压测（如 20 个并发页面）确认 `/api/llm` 调用不拉高其他接口的延迟，结果写进 PR。

## 5. 页面写自己的记录

Go 已有 `/api/packs/{name}/records/{collection}` 与 `/{record}` 路由（三期）。实现时确认现有方法；缺少写入时在同一处理器加 `PUT /api/packs/{name}/records/{collection}/{record}`（无 id 时 `POST` 创建）与 `DELETE`，复用 `ba/internal/packrecords` 中 `pack_records_upsert/delete` 的同一套校验与写入函数，并照常广播 `pack:records_changed`。

服务端校验：调用者必须是当前成员；小程序须对其开放且成员没有隐藏；小程序清单须声明 `records.write`；集合须属于该小程序。这一条在服务端检查，不只在桥接检查，因为 REST 路由对任何持令牌的调用者可见。

桥接新增 `records.upsert {collection, id?, data}`、`records.delete {collection, id}`，仅当本小程序声明了 `records.write`。

## 6. 智能体任务完成通知

宿主已有会话执行事件（`SessionHub` / Socket）。`PackFrame` 增加一个 `sessionEvents` 适配器（与现有 `sessions` 适配器同样由宿主注入），桥接在发送消息前为当前小程序拥有的会话订阅执行结束事件，发送被接受后推送：

```
{ type: "blade:pack:session_finished", session_id, status: "completed" | "failed" | "stopped" }
```

状态取自与对话界面同一来源的执行终态（I4）。在当前页面的 `session.send` 或带消息的 `session.create` 被接受后，桥接通知随后送达的实时及续传终态。执行开始和结束都在断线期间时，仍可在重连后收到通知。每个执行 ID 只通知一次。页面重新打开时用 `session.status` 查询当前状态。

## 7. 对话按小程序归组

对话列表需要知道对话归属哪个小程序。实现时确认会话列表条目里是否已有归属字段（三期 `pack_route`）；没有时在列表响应中增加 `pack` 字段，取值来源走已有归属记录，不在列表请求里逐条回查。

前端：桌面 `UnifiedSidebar` 与手机 `MobileSessionDrawer` 中，`pack` 非空的对话按小程序折叠成一组，组名为小程序标题，默认收起，组内按最近活动排序；成员隐藏或单位未开放的小程序不显示该组；搜索对话框照常列出。组的展开状态保存在本机。

## 8. 开发文档、类型与样例

- 文档：`docs/guides/miniapp-development.md`（如仓库已有指南目录则放那里）：清单格式、放置位置、桥接方法全表、开放接口清单（从 Go 清单生成或测试校验一致）、错误、调用规范（消耗额度的调用由点击触发）、一个约 40 行的桥接辅助脚本（页面直接拷贝使用，不引用外部资源）。
- 类型：`@blade-hq/agent-client` 导出桥接请求/响应类型。
- 样例：`examples/miniapps/{skill-ranking,my-session-stats,session-summary,ai-drawing-wall}/`，不进 `builtin/`（是否预装由用户统一捋预装清单时决定）。每个样例能按三期的导入方式安装。

AI 画图墙的人设要求智能体：有生图技能就用，没有就用代码画（SVG / matplotlib），把图片保存到工作区并用 `pack_records_upsert` 写入 `{prompt, image, status}`；图片以页面可显示的方式提供（`data:` URL，大小上限在实现时按记录大小限制确定）。

## 9. 覆盖面

| 维度 | 入口 |
|---|---|
| 清单校验 | 管理员安装 `POST /api/admin/miniapps`、单位交付导入 `POST /api/admin/unit/import`、内置包加载、导出导入往返 |
| 权限解析 | profile（内置 Web）、安装预览与升级差异 |
| 桥接 | 左侧导航页面、右侧页签页面（同一个 `PackFrame`） |
| 记录写入 | 页面 REST、智能体 lazy 工具（共享同一写入函数）、`pack:records_changed` 广播 |
| 对话归组 | 桌面侧栏、手机抽屉、搜索对话框、小程序被隐藏/不开放/暂停 |
| 执行通知 | 当前页面提交成功后送达的实时和续传终态。页面重开时用 `session.status`。 |
| 存储 | SQLite 与 PostgreSQL（如新增字段或路由涉及查询） |

## 10. 测试与验收

- Go：权限清单与契约测试；清单校验（未知/重复/皮肤声明）；预览差异；记录写入的四项服务端校验（非开放、成员隐藏、未声明、跨小程序集合）。
- TS：路径校验（逐条非法形态）、方法/路径匹配、未声明拒绝、401/403 透传、频率限制与缓存合并、页面关闭取消、`llm` 强制非流式、`session_finished` 只推本小程序对话。
- 真实浏览器：在本地开发环境安装四个样例，分别用管理员和普通成员打开验收需求 9；画图墙验证不轮询（网络面板无周期请求）。
- 未在本期验证的项写进 PR。
