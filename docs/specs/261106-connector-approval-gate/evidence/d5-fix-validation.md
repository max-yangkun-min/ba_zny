# D5 validation (2026-11-12)

## Reproduction

- `go -C ba test ./internal/server -run '^TestFeishuMessageSendRulesCoverModernCatalog$' -count=1`: **red before fix** (`im_messages_create group=feishu:messages:write, want stable sending group`). `/private/tmp/approval-d5-red.log`.
- `pnpm --dir apps/personal-agent exec tsx --test --test-name-pattern='missing live chat label' tests/action-origins.test.ts`: **red before fix** (`undefined` versus trusted stored group name). `/private/tmp/approval-d5-label-red.log`.

## Checks on fix

- Same rule grouping regression green. Real managed directory/settings/admission fixture covers allow/off/ask for all three tool spellings under AgentPurpose and WebPurpose.
- Real SQLite action gate + MCP fixture dispatch covers modern `params.receive_id_type=chat_id`, nested `data.receive_id`, same chat allow/no-card, cross chat/private/unknown/ask needing approval; normal and code-mode dispatch covered. Existing legacy send/reply and direct-person cases remain covered. Fixtures are not live Feishu or model E2E.
- `go -C ba test ./... -skip '^TestRootPreviewOccupiedPortAndUnauthenticatedAccess$'`: **pass**, `/private/tmp/approval-d5-go-full.log` (loop package169.061s). Only the previously proven baseline port case excluded.
- `go -C ba test ./internal/server ./internal/host/sessionmcp ./internal/host/actiongate ./internal/db -skip '^TestRootPreviewOccupiedPortAndUnauthenticatedAccess$'`: **pass**, `/private/tmp/approval-d5-go-related-skip.log`.
- `go -C ba test -race ./internal/server ./internal/host/sessionmcp ./internal/host/actiongate -run 'Test(Feishu|ManagedFeishu|MailApprovalGate)' -count=1`: **pass**; `go -C ba build ./cmd/ba ./cmd/runner`: **pass**. Logs `/private/tmp/approval-d5-race.log`, `approval-d5-go-build.log`.
- PA related storage/approval/push/recovery tests: **34/34 pass**; `pnpm build` (includes typecheck + production browser/server build): **pass**. `/private/tmp/approval-d5-pa-related.log`, `approval-d5-pa-build.log`.
- Name-query miss uses `SEARCH channel_events USING INDEX channel_event_display_name`, verified in actual SQLite EXPLAIN; only verified named events indexed. No remote request/Python path added. SQLite index installs via existing startup DDL before listen/engine; no BA schema or RequiredRevision change.
- Independent readonly Codex t4c found a real P2 synchronous name-scan cost. Fixed with matching partial expression index, then t4d rereview found **no new credible P1/P2**. `/private/tmp/approval-d5-review.md`, `approval-d5-review-final.md`. Review 30,002-row in-memory index experiment is not production disk performance.

## Coverage and boundaries

I1/I2/I5: current push and delegated request/origin identities unchanged; label lookup adds no history/parent authority. I3: shared BA managed admission and dispatch fix applies to Web/PA/extension/embed consumers. I4: source label freezes into existing origin/card snapshot; existing shared renderer and realtime/history storage paths unchanged. New raw-ID display regression is tested at source, and the existing shared card renderer already renders named places. No user answer or external business send during diagnosis. Existing pending D5 card remains untouched. D6 live verification remains required after deployment.

Shared React approval-card tests: **3/3 pass**, `/private/tmp/approval-d5-react-card.log` (name-plus-ID, terminal/busy interaction coverage). Initial PA all-files attempt left unmodified `mod-demo.test.ts` hanging; isolated rerun passed1/1 in3.02s. That attempt was terminated and the full suite rerun; do not count the hung attempt as pass.

Final PA full rerun on indexed code: **473/473 pass**, 15.09s, `/private/tmp/approval-d5-pa-full-rerun.log`. Final PA production build/typecheck passed after the index change. Full Go pass and all narrow checks refer to final relevant code. No real PG schema change in this fix (BA grouping only; PA's existing SQLite table gains an index).
