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
BladeClient, enabled pack name, declared collection names, and navigation callback.
Dispose the bridge when the account, pack profile, or frame changes. The built-in
Web does this in PackPage. The iframe keeps `sandbox="allow-scripts"` without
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
- `session.openByTag`: `{tag}`. Opens an existing owned route for this pack; it
  does not create a session. If a tag has several routes, it opens the first
  session in stable ID order.

The bridge accepts messages only from the bound frame Window. Opaque iframe
origins require `"*"` for replies; the Window check supplies the frame boundary.
Pack/account claims in page payloads never select authority. Pages cannot mutate
records through this bridge. The assistant's tools and authorized SDK consumers
use the same authenticated record API.
