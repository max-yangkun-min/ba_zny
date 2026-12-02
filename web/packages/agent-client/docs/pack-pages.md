# Pack pages and shared records

`client.packs.records` exposes authenticated `list`, `upsert`, `delete`, and
`onChanged` methods. Records belong to the current account, pack, and collection.
The server validates fields against the enabled pack's manifest. Upsert replaces
the record data; omitted fields are removed. Record changes and their internal
`record:<collection>` event commit together. Identical writes and missing deletes
do not generate another event. Queries use exact scalar filters, default to 100
records, and allow at most 200 records per page with `offset` pagination.

`onChanged` is an invalidation notification: reload records after a notification
or reconnect. The SDK rebinds listeners when its socket is replaced; call the
returned cleanup function when leaving the page.

## Sandboxed iframe protocol

Hosts can use `attachPackPageBridge` with the current frame Window, account-bound
BladeClient, enabled pack name, declared collection names, resolved permissions,
and navigation callback.
Dispose the bridge when the account, pack profile, or frame changes. The built-in
Web does this in `PackFrame`. The iframe keeps `sandbox="allow-scripts"` without
same-origin access or direct network access.

The page listens for `{type: "blade:pack:ready"}` from its parent. Hosts send this
after attaching the bridge and after iframe load, so a page need not race its
initial script against parent setup. The page then sends:

```js
parent.postMessage({
  type: "blade:pack:request", id: "request-1",
  method: "records.list", params: {collection: "cases", limit: 100, offset: 0}
}, "*")
```

Replies are `{type: "blade:pack:response", id, result}` or `{type:
"blade:pack:response", id, error}`. Supported methods:

- `records.list`: collection plus optional scalar `filter`, `limit`, `offset`.
- `records.subscribe` / `records.unsubscribe`: collection. Subscribing immediately
  sends an invalidation and subsequently sends `{type:
  "blade:pack:records_changed", collection}` after changes and reconnects.
- `events.emit`: `{type, payload, dedupe_key}`. Submits to the bound pack under
  the current account through `BladeClient`. A 202 response means saved, not run.
- `events.get`: `{id}`. Reads the current event status and skip/failure reason.
- `hook.get` / `hook.rotate`: `{}`. Reads address/key status or generates a new
  one-time key. Only hashes are stored; rotation immediately invalidates the old key.
- `records.clearSimulated`: `{collection}`. Deletes only records marked
  `simulated: true`; formal records and conversations stay. An in-flight assistant
  may still write records later, so stop simulation before clearing.
- `clipboard.copy`: `{text}` (at most 20000 characters). Copies through the host's
  clipboard; if the browser denies it, the page can select its example for manual copy.
- `session.openByTag`: `{tag}`. Opens an existing owned route for this pack; it
  opens an existing session. If a tag has several routes, it opens the first
  session in stable ID order.

The bridge accepts messages only from the bound frame Window. Opaque iframe
origins require `"*"` for replies; the Window check supplies the frame boundary.
Pack/account claims in page payloads never select authority. With `records.write`,
pages can upsert and delete records in their declared collections. Page writes and
assistant tools share validation and storage. For the full message catalog,
permissions, and samples, see the [miniapp development guide](../../../../docs/guides/miniapp-development.md).

### 外部请求

管理员上传目录 ZIP 安装小程序，旧 JSON 安装已退出。包中的 `http` 声明授权外部地址和方法，`permissions` 需包含 `http`。页面调用 `http.fetch {method,url,query?,headers?,body?}`，结果为 `{status,headers,data}`；宿主使用当前成员 BladeClient 转发给 Go，页面不能直接联网。密钥只用 `{{secret:NAME}}` 占位，由管理员单独填写，不传给页面。请求限制、ZIP 结构与极简搜索样例见[开发指南](../../../../docs/guides/miniapp-development.md)。

审查修正：共享密钥同时加密保存管理员填写时该占位符使用的 origin 集合（IDNA ASCII 主机、协议、有效端口）。小程序更新或单位导入增加新目的地时，旧密钥不会发出，管理端显示“需重新填写”；卸载时在同一数据库事务删除密钥。没有目的地授权的旧密钥也需重新填写。安装与单位导入预览展示规则的地址与方法变化。请求路径拒绝分号及编码点/斜杠/反斜杠，整站规则须写 `/*`。查询串解析失败直接报错。Mac 元数据在路径/类型验证后直接跳过，不解压、不占解压大小；非 UTF-8 文件名拒绝。HTTP 请求先限流再校验可用性，只读取清单元数据；单个小程序密钥状态也只查询该小程序。响应体按原始字节检测密钥原文，命中时整份拒绝，不修改业务数据。

管理员密钥写入：`client.admin.miniapps.setSecret(name, key, value, preview.secret_origins[key])`。传页面显示时的origin集合；不要在保存前重取最新集合后自动批准。当前清单已变化时接口返回409，要求刷新确认后再填写。首尾空白在保存前裁剪。
