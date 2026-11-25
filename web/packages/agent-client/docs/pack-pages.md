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
