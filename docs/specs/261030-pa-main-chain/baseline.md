# PA 主链路约定与回归基线

2026-10-30，核对提交 `3bbf6b58687139f39a3583873752df70ff8aeb06`。Related to #4132。

本记录保存已有证据和下一步验收缺口，不宣称 #4132 完成。用户在基线核对后要求提交 PR，本次先交付约定和核对结果；issue 继续 OPEN。当前行为以代码为准，不在本文重复字段或接口清单。

## 选择与范围

根 AGENTS.md 约束跨 PA/SDK/BA 的验收证据；PA AGENTS.md 复用原有 steer、问题来源和账本约定，补开发/review 检查要求。沿用现有测试，不新增按函数堆覆盖率的用例。真正缺少的是将 PA 接入真实 BA 队列、runner 和应用工具路径的验证，单独增加更多 mock 回执不能解决这个缺口。

本 PR 不修改运行逻辑、投递协议或状态机，不绕过压缩，不新增环境变量，不发版或部署。它不完成 issue 的第 2 项跨层回归交付，也不关闭 issue。

## 现有保证与证据边界

下表路径相对仓库根目录；实现及测试均以本记录的基线提交为准。PA 测试使用真实 PA 存储，但模拟了 SDK/BA 边界，不能证明真实 runner 消费。

| 不变量/场景 | 实现与已有回归 | 已执行结果与未覆盖项 |
| --- | --- | --- |
| I1 输入可靠投递、ACK 丢失后复用身份 | `apps/personal-agent/server/engine.ts` 的 process/deliverPrepared；`ba/internal/server/chat_queue_delivery_test.go` 的 TestGoQueueDeliveryKeepsReceiptIdentityAndCompensatesUnknownResult | Go 选定回归通过；尚缺 PA 原持久输入穿过 SDK、队列到 runner 的证据 |
| I1/I2/I5 主助手/worker 工作时 steer、旧工具晚返回 | `apps/personal-agent/tests/ledger.test.ts` 的用户输入直接 steer、同 run 两次输入归属等用例 | PA 回归通过；尚缺真实 runner/worker 并行场景 |
| I1/I2/I3/I5 原生等待后显式回答及普通消息 | `apps/personal-agent/server/questions.ts`；`apps/personal-agent/tests/ask-user-question.test.ts`；`ba/internal/server/chat_stop_waiting.go` 的 stopWaiting 及对应测试 | PA、Go 选定回归通过；尚缺 PA 调真实 stop 后等待解除、输入被消费及回复发布的组合 |
| I1/I3/I4 压缩终态迟到事件、真实压缩保护及恢复 | `apps/personal-agent/tests/idle-compaction.test.ts`；根目录已有流式/历史一致约定 | PA 空闲压缩回归通过；本轮未运行 SDK 压缩投影测试，未验证真实压缩故障解除后的全链路 |
| I1/I3/I5 活动归属/标题失败不阻断发布 | `apps/personal-agent/tests/ledger.test.ts` 的发布消息不依赖活动关联、标题失败等用例 | PA 回归通过；尚缺经真实工具目录/路由发布正文和附件的验证 |
| I3 真实应用工具目录、鉴权、调用身份 | `ba/internal/server/app_tools_test.go` 的 TestApplicationProviderUsesDispatcherAdmission | Go 选定回归通过；该测试的 provider 为夹具，尚未接真实 PA handler |
| I1/I3 两方向 ACK 丢失、暂时断线恢复 | 输入侧同上队列回执测试；PA 发布幂等测试分布在 `ledger.test.ts`、`workflow.test.ts` | 本轮未运行 workflow；两方向故障注入尚未组成真实跨层证据 |
| I1/I4/I5 新旧执行、重连、PA 重启与取消 | `apps/personal-agent/tests/ledger.test.ts` 的持久结果在重启及新执行期间准确结算旧活动等用例 | PA 回归通过；尚缺跨层重连/重启后再次消费与发布 |
| I1/I3 正常文本、附件/引用、固定测试工具及下一条输入 | 输入在 engine.process 中组装；发布由 `server/tools.ts` 的 send_user_message 拥有 | 尚未执行真实 PA→SDK→BA runner→工具→PA 时间线的整体检查，不能验收 |

## 可重复的基线命令

从仓库根目录执行：

```bash
(cd web && pnpm --filter @agent/personal-agent exec tsx --test \
  tests/ledger.test.ts tests/ask-user-question.test.ts \
  tests/idle-compaction.test.ts tests/main-preparation.test.ts \
  tests/tool-invocations.test.ts)
(cd ba && go test ./internal/server ./internal/apprpc \
  -run 'Test(.*(Waiting|Queue|Delivery|ApplicationProvider|Compaction|Finalization|Answer))' \
  -count=1)
```

本轮 PA 59/59 通过，无跳过；Go 两个包通过。Go 使用名称筛选，仅证明匹配的用例通过，不代表两个包的全量用例、PostgreSQL 或 SDK 消费方均已验证。文档修改后再次执行上述命令，结果记录在 PR。

## 补齐整体验收的落点

复用 `ba/internal/server/runner_replay_public_fixture_test.go` 和 `tests/test_go_session_topology_process.py` 的真实队列、runner、持久历史与公开传输结构，接入真实 PA 存储、SDK 和 ToolProvider。现有 replay 夹具的模型只返回普通输出，工具为空；直接运行它不能证明 send_user_message 回程。

固定模型场景应检查实际输入上下文，调用一个固定测试工具，再经真实 send_user_message 发布并读取 PA 持久正文/附件，随后处理下一条输入。按 #4132 验收表分别注入等待、压缩、归属/标题失败、双向 ACK 丢失与重连/重启，逐项记录持久请求、执行与发布身份。模拟 stop/getDelivery 直接改状态、换会话、清历史均不作为证据；发现表内真实断点才在所属共享层修复。未补齐前保持 issue OPEN。
