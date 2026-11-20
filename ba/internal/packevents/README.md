# Pack events

This package implements [design §8](../../../docs/specs/261105-baibian-ba/design.md#8-事件与路由).
It owns event decisions, tag routes and hard limits; it never owns an execution
loop or a second session lifecycle. `packstate` supplies the shared SQL dialect
and cross-process transaction lock used by pack events and records.

`POST /api/packs/{name}/events` accepts `{type, payload, dedupe_key}` for the
authenticated account. A 202 response proves durable admission only. The same
key returns the original event, including its original payload and version.
`GET /api/packs/{name}/events/{event}` reads its current status. Source identities
are taken from the authenticated account and database, never from event content.

The service first commits admission, then saves all function decisions and limit
reservations in a transaction. A tag can route to multiple owned sessions. The
missing-route policy is `create` or `drop`, with `busy: queue`. Failed functions
mark the event failed before any route or limit changes. No matching route/rule
or an exhausted limit marks it skipped with a reason.

Defaults are 50 wakeups per UTC day and 6 consecutive events per tag. An explicit
zero/negative limit stops delivery. Daily reservations count each target session;
the tag counter advances once per matching event. Reservations are conservative:
they are not refunded if later creation/delivery fails. Only a new persisted user
message in one of the tag's conversations resets the consecutive counter; event
messages do not reset it, and the same user entry cannot reset it repeatedly.

Session creation uses a stable reserved session ID, then calls the existing
Python `Engine.create_session` only for a new tag. Engine still owns metadata,
workspace setup and sandbox bookkeeping; recreating those in Go would duplicate
the session lifecycle. The internal endpoint performs all synchronous work in a
worker thread, using the existing shared file lock to serialize uncertain/repeated
creates. Existing ready routes make no additional Python creation request. Queue
dispatch keeps its existing retained Python preparation call; provenance checks
and all event decisions stay in Go.

Delivery reuses `chatqueue.Enqueue` with an immutable request ID for each
event/session. Crashes after enqueue reuse that same ID. The existing dispatcher
handles busy sessions, pause/resume, retries and run identity. An event becomes
`delivered` only when those queue receipts are consumed, not on Redis acceptance
or run completion. Event execution completion is still represented by the normal
runner history. Disabling/upgrading a pack invalidates new queued event starts;
the ordinary user queue is unaffected.

The runner's held-lock history write boundary stamps the source on the exact
matching input request. The agent loop is unchanged. Go and SDK projections use
that persisted source, and shared React full/lite chat views display its card.
Python projections were retired; the Python changes here are the retained input
contract and cold session creation, not a reintroduced projection path.

Input guards bound payloads at 256 KiB, event type/key at 128 bytes and tags at
256 bytes. These protect storage and fit the existing queue request contract.
The 1-second scan prioritizes undecided events over receipts waiting for a busy
session; the existing queue has its own recovery scan and notification channel.

Tests use SQLite and `PACK_TEST_POSTGRES` (a PostgreSQL URL). The server integration
fixture runs the real durable queue, Redis, history writer and Go loop, with
controlled model/business preparation; it does not claim full sandbox E2E.

The built-in `case-desk` style uses the same event chain. Its page owns sample
mail timers; the server creates no simulation schedule. Samples mark resulting
case records with `simulated: true` through the style persona.

The public hook entry accepts `X-Blade-Key` and never uses login or payload
identity. Keys have 256 bits of random entropy; only their SHA-256 digests are
stored in `pack_hook_key`. The same account/pack write lock protects rotation,
admission and a shared 60-requests-per-UTC-minute counter. Admission rechecks
the key and active style inside that transaction, and uses the same event insert
and uniqueness constraint as the login route. Invalid keys/inactive styles return
401 without saving an event, and quota overflow returns 429. Entry ownership and
address display are described in [the Go server boundary](../server/README.md#风格消息接入).
