# 开发 BA 小程序

## 打包并安装

小程序是运行在 BA 中的 HTML 页面。管理员在「管理后台 → 单位定制 → 小程序」上传 ZIP、确认权限、打开「开放」并保存。升级时提高 `version`，管理员会在确认页看到新增权限。

压缩包包含小程序目录本身：根目录 `pack.json` 与清单引用的页面、人设、`fn/` 等文件。也接受 Mac 右键压缩产生的单顶层文件夹，忽略 `__MACOSX` 和 `.DS_Store`。不再接受旧 JSON 上传。仅支持 UTF-8 文本，图片内联为 data: URL；实际解压内容最多 6 MiB、压缩包最多 8 MiB、最多 512 项。拒绝绝对路径、点段、重复路径、链接和二进制文件。

最小 `pack.json`：

```json
{
  "kind": "miniapp", "name": "my-notes", "version": "1.0.0", "title": "我的笔记",
  "permissions": ["me.read"],
  "components": [{ "id": "my-notes.page", "kind": "iframe", "title": "我的笔记", "regions": ["nav"], "entry": "index.html" }]
}
```

将 `pack.json` 和 `index.html` 压缩到 ZIP，上传后确认权限并安装。皮肤上传与单位设置导入导出格式不变。

- `name` 用小写字母、数字和连字符，组件 ID 以包名加点开头。每个组件选一个位置，`nav` 放左侧导航，`right` 放普通对话的右侧页签，每个位置最多一个页面。
- `permissions` 可省略。每个名称只声明一次。安装预览会显示声明的用途。
- 可选字段包括 `summary`、`icon`、`persona`、`collections`、`hooks`、`triggers` 和 `limits`。人设文件用于本小程序拥有的对话。集合按成员隔离，字段类型支持 `string`、`number`、`boolean`、`date`（YYYY-MM-DD）、`datetime`（RFC 3339）。包结构可参考圆桌讨论室。 [圆桌讨论室清单](../../builtin/packs/miniapps/roundtable/pack.json)
- 将 JS 和 CSS 内联到入口 HTML。页面在沙盒内通过消息使用宿主能力，CSP 禁止连接外部网络。图片可使用 `data:` 或 `blob:` URL。内置 Web 从左侧导航和右侧页签渲染页面，宿主桥接由 SDK 提供。

## 页面消息

页面用 `window.parent.postMessage` 发送 `{ type: "blade:pack:request", id, method, params }`。每次使用不同的 `id`，最长 128 个字符。无参数也传 `params: {}`。等宿主发送 `blade:pack:ready` 再发第一条消息，仅接收来自 `window.parent` 的消息。宿主以当前成员身份执行并返回同 ID 的 `{ type: "blade:pack:response", id, result }`，失败返回 `error` 文本。

将下方辅助脚本内联到 HTML 的业务脚本前。脚本约 40 行，无运行时依赖。TypeScript 项目可以用 `import type { PackPageRequest, PackPageResponse, PackPageMethods, PackPageSessionFinished } from "@blade-hq/agent-client"`。 [可直接复制的 bridge.js](../../examples/miniapps/bridge.js)

```js
const { status, data } = await pack.call("api.request", {
  method: "GET",
  path: "/api/sessions",
  query: { limit: 20, offset: 0 },
})
```

内置 Web 发出的 `blade:pack:ready` 可附带 `session_app_titles: [{ name, title }]`，供声明 `sessions.read` 的页面显示当前单位已开放的小程序标题。

宿主消息还有 `blade:pack:theme`（`theme`、`styleTheme`、`colors`）和 `blade:pack:context`（本小程序拥有当前对话时包含 `session_id`，否则为 `null`）。

## 开放接口

Go 权限清单是接口组的唯一运行时来源，仓库测试校验下表的权限、方法与路径。 [权限定义](../../ba/internal/pack/permissions.go)

| 权限组 | 方法与路径 | 参数与响应 |
|---|---|---|
| `sessions.read` | `GET /api/sessions` | 允许 `limit`、`offset`、`solution_id`、`solution_registry_id`、`chat_group_id`。返回 `{ items, total, limit, offset }`。条目含 `id`、`intent`、`created_at`、`updated_at`、`status`、可选 `pack`。只包含当前成员的会话。按标题筛选时，在页面内筛选返回的 `intent`。 |
| `market.read` | `GET /api/skill-store/catalog` | `limit` 范围 1–1000。返回 `{ skills, total, ok }`，条目字段为 `id`、`name`、`display_name`、`description`、`org_display_name`、`install_count` 和 `is_installed`。 |
| `market.read` | `GET /api/skills/installed` | 返回当前成员已安装的远程技能条目数组，字段与技能目录条目一致。 |
| `me.read` | `GET /api/auth/me` | 返回 `{ display_name, avatar_url }`，头像可为 `null`。宿主固定请求展示视图。 |
| `llm` | `POST /api/llm/chat/completions` | 只使用 `messages`、可选的 `model`、`temperature` 和 `max_tokens`，强制非流式。返回 OpenAI 兼容的完成结果，包含模型信息、`choices` 中的消息与结束原因，以及 `usage` 中的用量。 |
| `http` | 无 HTTP 透传 | 通过 `http.fetch` 访问清单声明的外部服务。 |
| `records.write` | 无 HTTP 透传 | 开放写自己集合的 `records.upsert`、`records.delete`。 |

`api.request` 只接受 `/api/` 开头的路径，查询参数单独传入 `query`，值必须是字符串、有限数字或布尔值。仅接受各路由声明的查询参数。不支持的参数会在发请求前报错，错误包含参数名。会话列表禁止 `q` 正文搜索。路径拒绝查询串、片段、点段、重复斜杠、反斜杠、编码斜杠及控制字符。结果为 `{ status, data }`，非 JSON 响应用 `null`。成功响应按各路由声明的白名单选取字段，列表条目也逐项选取。错误响应保留状态码与 JSON。401、403、404 由页面根据 `status` 和 `data.detail` 展示，宿主不重试。遇到未开放或未声明的路由，桥接返回权限错误。

每个页面实例的普通接口每秒补充 5 次调用额度，突发上限 20 次。相同 GET 查询共用进行中的请求，同一成功结果可复用 5 秒。模型调用每分钟至多 10 次，同时只能进行一次。超额时直接返回「调用太频繁，请稍后再试」。请求体上限 256 KiB，响应体上限 2 MiB。离开页面会取消还在进行的桥接请求。

## 桥接方法

| 方法 | 参数 | 成功结果 |
|---|---|---|
| `api.request` | `{ method, path, query?, body? }` | `{ status, data }` |
| `http.fetch` | `{ method, url, query?, headers?, body? }` | `{ status, headers, data }`（JSON 自动解析，否则文本） |
| `llm.complete` | `{ messages, model?, temperature?, max_tokens? }` | Chat Completion；失败返回适合展示的错误 |
| `session.create` | `{ tag?, title?, message?, request_id? }` | `{ session_id }`，可选 `message` 会作为第一条输入 |
| `session.send` | `{ session_id, message, request_id? }` | `{ accepted: true }` |
| `session.status` | `{ session_id }` | `{ tag?, state, title, last_reply? }`，状态为 `idle`、`running`、`waiting_input` |
| `session.open` | `{ session_id }` | `{ session_id }` 并打开对话 |
| `session.openByTag` | `{ tag }` | `{ session_id }` 并打开对应对话 |
| `nav.open` | `{ target }` | `{ opened: true }`，接受有效的内置入口或本包页面 |
| `clipboard.copy` | `{ text }` | `{ copied: true }` |
| `events.emit` | `{ type, payload, dedupe_key }` | 事件对象，含 `id`、`status`、`reason` 等 |
| `events.get` | `{ id }` | 事件对象 |
| `hook.get` / `hook.rotate` | `{}` | `{ configured, url, key? }`，仅用于小程序自己的业务事件接收地址 |
| `records.list` | `{ collection, filter?, limit?, offset? }` | `{ items }`，条目含 `id`、`data`、`rev`、`updated_at` |
| `records.subscribe` | `{ collection }` | `{ subscribed: true }`，订阅后推送一次集合刷新信号 |
| `records.unsubscribe` | `{ collection }` | `{ subscribed: false }` |
| `records.clearSimulated` | `{ collection }` | `{ deleted: number }`，清理标记为模拟的对象 |
| `records.upsert` | `{ collection, id?, data }` | 完整记录对象。省略 `id` 会创建新记录。 |
| `records.delete` | `{ collection, id }` | `{ deleted: boolean }` |

模型调用与发起或发送对话必须由成员点击触发，这些操作可能消耗额度。省略 `model` 时沿用该成员新建对话的默认模型规则。没有可用模型或额度不足时，把桥接错误展示给成员。

监听 `blade:pack:session_finished` 获取 `session_id` 和 `completed`、`failed`、`stopped`。当前页面成功提交后，每次执行至多收到一次结束提示。网络异常时提示可能无法送达。页面以当前请求对应的记录判断结果，并提供「查看进度」入口，让成员调用 `session.status` 查询会话状态。独立任务会话提交后的 `idle` 表示当前没有执行，任务成功与否仍由结果记录判断。

结构化结果由智能体经 `pack_records_upsert` 保存在包自己的集合。页面收到 `blade:pack:records_changed`（含 `collection`）后调用 `records.list` 刷新。可以用写入记录的请求 ID 筛选出当前任务的结果，完成或失败时恢复提交按钮。记录数据对象上限 128 KiB。

## 运行样例

```sh
node examples/miniapps/pack.mjs all /tmp/blade-miniapps
```

逐个上传生成的五个 ZIP 压缩包 并开放。命令的第一个参数也接受单个样例名。入口 HTML 和清单可直接修改。 [样例源码](../../examples/miniapps)

- **Skill 排行榜**按目录返回的安装数排序，展示当前成员已安装的技能，点击进入样例内的技能详情。
- **我的会话统计**展示近 30 天每日新建量、最常用的小程序和最近活跃的 10 个对话。
- **会话一键总结**用所选会话的列表摘要调用模型，需要当前成员拥有可用模型。
- **AI 画图墙**用独立对话生成画作，需要可用模型与沙盒。图片由集合变更通知触发刷新，数据 URL 请控制在 120 KiB 以内。

## 访问单位外部服务

页面仍不能直接联网。声明 `permissions: ["http"]`，并在 `pack.json` 添加：

```json
"http": [{ "url": "https://search.intra/api/*", "methods": ["GET"], "headers": { "Authorization": "Bearer {{secret:search_token}}" } }]
```

规则按协议、主机、有效端口和路径匹配，只支持路径末尾 `*` 前缀匹配。密钥只能用 `{{secret:NAME}}` 占位，由管理员在小程序列表填写、替换或清除；接口只显示已填写状态，导出不包含密钥。页面不能覆盖声明的请求头，也不能设置 Cookie、Host 等敏感头。页面只能传 Accept、Accept-Language、Content-Type；固定 Authorization 或 X-Api-Key 由清单声明。

```js
const result = await pack.call("http.fetch", {
  method: "GET", url: "https://search.intra/api/search", query: { q: "合同" }
})
if (result.status >= 400) throw new Error(`查询失败（${result.status}）`)
```

请求由 BA 服务器发出，需要该成员当前可用的小程序与 http 权限。服务器拨号时拦截回环、未指定、链路本地与云元数据地址，不自动跟随跳转；允许单位局域网地址。超时15秒，请求体256 KiB，响应体2 MiB，服务端每成员每小程序每分钟60次；桥接共享普通接口调用额度。响应只返回 content-type 等安全头，响应体包含密钥原文时拒绝整份响应。离开页面会取消请求。

**极简搜索**样例有搜索框并展示前10条结果，链接作为文本展示。先在搜索服务器上运行 `SEARCH_TOKEN=your-token node examples/miniapps/minimal-search/mock-server.mjs`，把清单及页面中的示例地址改为该服务器的 LAN 地址后打包；管理员填写同一 token。未填写时提示联系管理员，错误 token 显示上游401。

审查修正：共享密钥同时加密保存管理员填写时该占位符使用的 origin 集合（IDNA ASCII 主机、协议、有效端口）。小程序更新或单位导入增加新目的地时，旧密钥不会发出，管理端显示“需重新填写”；卸载时在同一数据库事务删除密钥。没有目的地授权的旧密钥也需重新填写。安装与单位导入预览展示规则的地址与方法变化。请求路径拒绝分号及编码点/斜杠/反斜杠，整站规则须写 `/*`。查询串解析失败直接报错。Mac 元数据在路径/类型验证后直接跳过，不解压、不占解压大小；非 UTF-8 文件名拒绝。HTTP 请求先限流再校验可用性，只读取清单元数据；单个小程序密钥状态也只查询该小程序。响应体按原始字节检测密钥原文，命中时整份拒绝，不修改业务数据。

敏感请求头（Authorization、X-Api-Key，以及名称含key/token/auth/secret的头）不能包含明文密钥或混入固定密钥片段；例如只写 `Bearer {{secret:search_token}}`，不能写 `Bearer literal-{{secret:search_token}}`。密钥填写时会裁掉首尾空白。管理员保存时必须携带当前预览的 `secret_origins`，若页面显示的目的地已变化，服务端会提示刷新后重新确认。
