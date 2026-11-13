# Current task chain approval policy — 2026-11-12

User accepted scope: current input's main turn and causal delegated work only; old main history can still be visible to the model and may leak into an original-place reply. No history/taint reset or online data mutation.

## Failing regression before implementation

- `go test ./internal/host/actiongate -run TestCurrentTaskChainIgnoresLegacyPrivateHistory -count=1`: FAIL. Seeded 135 old external/private origins, a legacy session marker and historical edges; current trusted push resolved `Bound:true External:true Unresolved:true Private:true`, incorrectly inheriting old sources.
- `pnpm exec tsx --test tests/action-origins.test.ts`: FAIL (2). New PA command snapshots still registered unrelated visible history.
- Raw local logs: `/private/tmp/approval-chain-before-go.log`, `/private/tmp/approval-chain-before-pa.log`.

## Final local checks

Go uses `/opt/homebrew/opt/go@1.26/bin/go`; paths below are from `ba/` unless noted.

- `go test ./... -skip '^TestRootPreviewOccupiedPortAndUnauthenticatedAccess$'`: PASS, `/private/tmp/approval-chain-ba-final.log`. Only the previously established port baseline case excluded. First full run found an old imported-history assertion for the superseded policy; updated it, reran server and full suite successfully.
- `go test ./internal/db`: PASS, `/private/tmp/approval-chain-db.log`. No schema migration or revision change in this patch.
- `go test -race ./internal/host/actiongate ./internal/host/sessionmcp`: PASS, `/private/tmp/approval-chain-race.log`.
- `PA_ACTION_GATE_TEST=1 go test ./internal/server -run TestManagedPushDelegationOriginalPlaceCrossLayer -count=1 -v`: PASS, trusted-current and merged-unknown. Real PA managed HTTP ingress, routing/SQLite, delegation, SDK HTTP, BA origin authentication/SQLite and MCP dispatch; prepared/queue/execution rows and SW catalog/provider are controlled fixtures. **Not a real runner/provider E2E acceptance.** `/private/tmp/approval-chain-cross-layer.log`.
- PA `pnpm test`: 471/471 PASS, `/private/tmp/approval-chain-pa-full.log`.
- PA `pnpm build` (includes `tsc --noEmit`): PASS, `/private/tmp/approval-chain-pa-build.log`.
- Biome on touched PA TS files reports three unchanged baseline style diagnostics (useTemplate in action-origins.ts and two useSingleVarDeclarator in managed-push.test.ts). Confirmed exact lines in HEAD via git show; no newly added lint diagnostics. `/private/tmp/approval-chain-biome.log`. Initial ESLint attempts used wrong base paths and were not validation evidence.
- `git diff --check`: PASS.

## PostgreSQL 16 (real, temporary local container)

CI image `postgres:16-alpine`. Started only `pa-a-pg`:

```
docker run -d --rm --name pa-a-pg -e POSTGRES_PASSWORD=pg -p 127.0.0.1:0:5432 postgres:16-alpine
docker port pa-a-pg 5432
# 127.0.0.1:55034
# from server/
BLADE_AGENT_DATABASE_URL=postgresql+psycopg://postgres:pg@127.0.0.1:55034/postgres ../.venv/bin/alembic upgrade head
# from ba/
ACTIONGATE_TEST_PG_URL=postgres://postgres:pg@127.0.0.1:55034/postgres go test ./internal/host/actiongate -count=1 -v
docker stop pa-a-pg
```

PASS: fresh migration through `b82c16f0d933`, five concurrent workers marking one current chain, frozen approval concurrent dedup/claim, old queue history excluded from a new prepared input. No skipped PG cases in this package. Logs `/private/tmp/approval-chain-pg-migration.log`, `/private/tmp/approval-chain-pg.log`. Container stopped/removed; other containers untouched.

## Independent adversarial review

Read-only Codex, `hc run --bg`, `--no-daemon`, `gpt-6.1-sol`, medium/fast, label `herdr.space=spb04dde537377a88a48ee3c37352c1742`; terminal `t47` / `approval-chain-review`. Reviewed current source diff and C4 commit `a01fc0a40`. No supported P1/P2. Full report `/private/tmp/approval-chain-review.md`. Reviewer correctly notes controlled fixtures do not establish live E2E; final full Go run completed after the review.

## Invariants and consumers

I1/I2/I5: retain existing command/request/queue execution proof and causal ledger parents (including co-consumed merged inputs); no new waiting mechanism, no input injection. I3: shared BA dispatch covers ordinary/lazy/code_mode/App calls; ask/cross-place/unverified/current private remain gated, only allow+verified original place+no current read is exempt. Main and sibling worker private reads propagate on common causal roots; a later independent request does not inherit them. I4: no new approval state/projection protocol; C4 uses the existing persistent snapshot in PA and shared agent-react cards (Web/extension/embed), with its separate regression evidence. Python unchanged, no added event-loop work.

78 remains untouched in this patch. Deploy together with C4 and t48's #4429 fix after its PR is ready; real test 4 still pending. Existing frozen cards and audit rows retain their contents.
