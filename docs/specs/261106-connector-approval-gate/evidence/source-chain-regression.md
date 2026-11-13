# 2026-11-10 来源链修复受控证据

非 live E2E；不含78私人邮件正文或凭证。

## PA 当前来源修复前失败

```text
(node:83400) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
✔ real PA storage retains external provenance through delegation and restart (43.736209ms)
✔ legacy visible history stays unknown/private after a new verified owner input (34.611084ms)
✖ delegation keeps the current push as reply authority without replaying unrelated main history (41.585833ms)
ℹ tests 3
ℹ suites 0
ℹ pass 2
ℹ fail 1
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 611.3285

✖ failing tests:

test at tests/action-origins.test.ts:65:1
✖ delegation keeps the current push as reply authority without replaying unrelated main history (41.585833ms)
  AssertionError [ERR_ASSERTION]: only the tool invocation current input grants reply authority
  + actual - expected

    [
  +   '36af3ab8-70d4-40aa-bbee-7a6d8432c7ac',
      '21fa18de-30ed-4682-8f2b-14d9d7867d09'
    ]

      at TestContext.<anonymous> (/Users/4paradigm/github/blade-agent-wt/connector-approval-gate/apps/personal-agent/tests/action-origins.test.ts:78:12)
      at Test.runInAsyncScope (node:async_hooks:214:14)
      at Test.run (node:internal/test_runner/test:1047:25)
      at Test.processPendingSubtests (node:internal/test_runner/test:744:18)
      at Test.postRun (node:internal/test_runner/test:1173:19)
      at Test.run (node:internal/test_runner/test:1101:12)
      at async Test.processPendingSubtests (node:internal/test_runner/test:744:7) {
    generatedMessage: false,
    code: 'ERR_ASSERTION',
    actual: [ '36af3ab8-70d4-40aa-bbee-7a6d8432c7ac', '21fa18de-30ed-4682-8f2b-14d9d7867d09' ],
    expected: [ '21fa18de-30ed-4682-8f2b-14d9d7867d09' ],
    operator: 'deepStrictEqual'
  }
```

## 私聊原人修复前失败

```text
--- FAIL: TestFeishuOriginalPersonRequiresTrustedPrivateConversation (0.00s)
    --- FAIL: TestFeishuOriginalPersonRequiresTrustedPrivateConversation/message_send/same-person-private (0.00s)
        action_feishu_test.go:27: original=false want true
    --- FAIL: TestFeishuOriginalPersonRequiresTrustedPrivateConversation/im_messages_create/same-person-private (0.00s)
        action_feishu_test.go:27: original=false want true
FAIL
FAIL	github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp	0.763s
FAIL
```

## 审查合并输入/原生回答修复前失败

```text
✖ delegation retains every co-consumed merged command, including unknown inputs (28.444334ms)
✖ native answer retains the exact question-producing command instead of unrelated history (35.705667ms)
✖ failing tests:
✖ delegation retains every co-consumed merged command, including unknown inputs (28.444334ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
  + Set(1) {
  - Set(2) {
    actual: Set(1) { '9584c3d0-6ef7-4fe8-a403-3e4b2eca7de0' },
    expected: Set(2) { '9584c3d0-6ef7-4fe8-a403-3e4b2eca7de0', '0a42c19c-98e3-4306-85fc-c1eafa1aa631' },
✖ native answer retains the exact question-producing command instead of unrelated history (35.705667ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
    actual: [],
    expected: [ '47206a61-d978-42c1-839c-a823220eafaf' ],
```

## 跨层最终回归（含合并未知来源）

```text
=== RUN   TestManagedPushDelegationOriginalPlaceCrossLayer
=== RUN   TestManagedPushDelegationOriginalPlaceCrossLayer/trusted-current
    action_origins_cross_layer_test.go:90: PA persisted identities: (node:92725) ExperimentalWarning: SQLite is an experimental feature and might change at any time
        (Use `node --trace-warnings ...` to show where the warning was created)
        {"main_command":"c6e7fba9-a13a-4b30-809f-21bfff74f07d","worker_command":"cb3fa82f-d93f-430d-872d-b8f9879b7975","task":"1509db8b-7786-4b8c-b302-987743465636"}
=== RUN   TestManagedPushDelegationOriginalPlaceCrossLayer/merged-unknown
    action_origins_cross_layer_test.go:90: PA persisted identities: (node:92747) ExperimentalWarning: SQLite is an experimental feature and might change at any time
        (Use `node --trace-warnings ...` to show where the warning was created)
        {"main_command":"00f6b27d-f2cb-4ce8-8e7b-d42e12027169","worker_command":"6895897b-a5a3-464f-9e4f-04b1a4118777","task":"8d780518-9092-4dc6-b5aa-bcd38251bb25"}
--- PASS: TestManagedPushDelegationOriginalPlaceCrossLayer (2.28s)
    --- PASS: TestManagedPushDelegationOriginalPlaceCrossLayer/trusted-current (1.40s)
    --- PASS: TestManagedPushDelegationOriginalPlaceCrossLayer/merged-unknown (0.89s)
PASS
ok  	github.com/blade-hq/blade-agent/ba/internal/server	3.273s
```

## 真实 PostgreSQL 16 五worker来源和审批并发

```text
=== RUN   TestOriginsPostgreSQLConcurrentWorkers
--- PASS: TestOriginsPostgreSQLConcurrentWorkers (0.16s)
=== RUN   TestFrozenApprovalPostgreSQLConcurrentWorkers
--- PASS: TestFrozenApprovalPostgreSQLConcurrentWorkers (0.14s)
=== RUN   TestLegacyHistoryPostgreSQLDoesNotAcquireOwnerExemption
--- PASS: TestLegacyHistoryPostgreSQLDoesNotAcquireOwnerExemption (0.14s)
PASS
ok  	github.com/blade-hq/blade-agent/ba/internal/host/actiongate	0.941s
```
