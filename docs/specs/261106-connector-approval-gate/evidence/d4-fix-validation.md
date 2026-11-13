# D4: platform approval wording and current rule Context

## Reproduction evidence

See [live D4 trace](d4-markdown-confirmation.json). A trusted live SW event/hook218 reached PA event214 and main request `b4e41ca5-e710-4566-a8d5-d71c264f7810`, execution `ex_35bd797d8d82`. Main finished after 17 successful GLM calls (259945ms cumulative); fitting did not abort. It only called send_user_message and persisted ordinary Markdown message `4f769f6f-c846-43bf-90d9-b259658e2337`; no worker, connector send/reply or real approval record. D4 did not pass business acceptance.

At this request, send group was allow; current-chain diagnostics were bound=true, one original place, private=false, unresolved=false. This is a read-only source diagnostic, not a frozen outbound decision (no outbound call happened). The connected-connectors Context had no group state at all, so this is not evidence of a stale ask contribution. The actual frozen tool config retained old C3 wording requiring a question before delegation, conflicting with the platform-card contract in role instructions. Prior cards could influence the model; imitation is not proven, and no hidden model reasoning is inferred. Private owner preferences and raw model requests stay outside Git.

## Failed before implementation

- PA `pnpm exec tsx --test tests/confirmation-contract.test.ts`: new platform-card/delegation/Markdown contract fails, existing three pass. `/private/tmp/approval-d4-prompt-red.log`.
- `go test ./internal/runner/serverapi -run TestConnectorRuleAskToAllowUpdatesDiffAndSurvivesReload -count=1`: fails because connector Context has no current ask/allow state. `/private/tmp/approval-d4-context-red.log`.

## Fix scope

- Align main/worker roles, external-events Skill, Feishu guide, delegate/append/message tool descriptions and ask-prefix semantics: call/delegate according to current rules; platform creates necessary cards; no conversational/Markdown approval request. Business clarification is still allowed, and chat consent does not replace platform approval.
- Reuse rule groups/overrides already computed in fresh Admission after managed expansion. Emit only group ID/label/value to existing connector-catalog, not tool catalogs or credentials. No additional package scan, remote metadata query or Python work.
- Existing ContextProjector uses diff; a current full snapshot replaces old group settings. Tests exercise ask→allow, unchanged dedup, JSON history reload, root/child propagation, escaping and connected-host rules after PUT. Dispatch/off/ask/origin guards unchanged. No schema/revision/API state-machine change.

## Passed local checks

Go binary: `/opt/homebrew/opt/go@1.26/bin/go`.

- PA `pnpm test`: 472/472, `/private/tmp/approval-d4-pa-full.log`.
- PA `pnpm build` (includes typecheck): PASS, `/private/tmp/approval-d4-pa-build.log`.
- BA `go test ./... -skip '^TestRootPreviewOccupiedPortAndUnauthenticatedAccess$'`: PASS (known port baseline excluded), `/private/tmp/approval-d4-ba-full.log`.
- Focused `go test ./internal/host/sessionmcp ./internal/runner/serverapi ./internal/runner/context ./internal/server -skip '^TestRootPreviewOccupiedPortAndUnauthenticatedAccess$'`: PASS, `/private/tmp/approval-d4-go.log`.
- `go test -race ./internal/host/sessionmcp ./internal/runner/serverapi ./internal/runner/context`: PASS, `/private/tmp/approval-d4-race.log`.
- Root/child rule propagation/escaping and ask→allow projector tests rerun after the final test addition: PASS, `/private/tmp/approval-d4-root-child.log`.
- Real temporary PostgreSQL16 `TestRuleStorePostgres`: PASS, `/private/tmp/approval-d4-pg.log`. Container command `docker run -d --rm --name pa-a-pg -e POSTGRES_PASSWORD=pg -p 127.0.0.1:0:5432 postgres:16-alpine`; port55035; `BLADE_AGENT_TEST_PG_URL=postgresql://postgres:pg@127.0.0.1:55035/postgres go test ./internal/host/sessionmcp -run TestRuleStorePostgres -count=1 -v`; stopped via `docker stop pa-a-pg`. No new SQL/schema or RequiredRevision change.
- `git diff --check`: PASS.

Independent read-only Codex adversarial review (`t4b`, gpt-6.1-sol medium/fast, --no-daemon, requested space label): no supported P1/P2, `/private/tmp/approval-d4-review.md`. Reviewer did not execute tests or access78.

## Coverage / limits

I1/I2/I5: existing durable input/ledger/owner identity, task handoff and pending behavior unchanged. I3: prompts route work to existing dispatcher; platform confirmation still enforced there. I4: standard Go ContextProjector diff and persisted history, no alternate PA projection. BA Web, PA, extension and embedded SDK all receive the same runner contribution; no REST/WS/public SDK event or schema change, no host-specific UI. No Python change or hot-path blocking. These contract/storage/controlled gateway tests do not prove real GLM behavior or business delivery. Deploy BA/runner (both sides of the internal catalog) and PA, then user must retest with new input; old D4 Markdown/evidence stays untouched.
