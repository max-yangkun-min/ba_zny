# 聊天一致性夹具

同一次会话的协议数据（socket 帧 + REST `/turns` 响应）分别经**实时、历史、断线重连、回放**四条路径喂给运行时，比对最终的消息语义状态与渲染结果。对应仓库硬规则「流式与历史必须产生相同结果」与 #3057 的不变量 I3。

样本只记录协议，不依赖任何一侧运行时的内部实现。两侧各有一个薄适配器：

| 运行时 | 适配器 | 测试 |
| --- | --- | --- |
| agent-client `SessionHub` + `AgentSession` | `agent-session-adapter.ts` | `packages/agent-client/tests/chat-consistency.test.ts` |
| 内置 Web `AgentSocket` + `chat-store`（旧运行时） | 写在测试文件里 | `apps/web/tests/chat-consistency.test.ts` |

内置 Web 旧运行时删除（#3060）后，只删 Web 那个测试文件；本目录与 AgentSession 一侧原样保留。

## 目录

```
chat-consistency/
  harness.ts                 样本类型、协议级假服务端 FakeServer、路径编排 runPath、归一化、破坏样本的工具
  agent-session-adapter.ts   AgentSession 一侧的适配器
  generate.mjs               生成手写样本（需要本机 go）
  samples/*.json             手写样本（generate.mjs 的产物，提交入库）
  recorded/*.json            录制样本（真实后端录制，放进来即自动纳入测试）
```

## 样本格式 `blade-chat-consistency/v1`

```jsonc
{
  "format": "blade-chat-consistency/v1",
  "name": "tool-success",            // 文件名同名，测试用例以它命名
  "title": "工具成功",
  "categories": ["tool_success"],    // 覆盖的事件类别，见下方清单
  "source": "handwritten",           // handwritten | recorded
  "session_id": "fx-tool-success",
  "frames": [                        // 客户端按顺序收到的 socket 帧
    { "event": "chat:start",  "data": { "session_id": "…", "message": "…", "chat_run_id": "…" } },
    { "event": "turn:events", "data": { "session_id": "…", "events": [ { "type": "loop:turn", "payload": { … } } ] } },
    { "event": "chat:end",    "data": { "session_id": "…", "status": "completed", … } }
  ],
  "history": {
    "entries": [ … ],                // 可选：落盘的 session.jsonl 条目，只供排查与重新生成，测试不读
    "snapshots": [                   // GET /api/sessions/:id/turns 的原始响应
      { "from_frames": 0, "entry_count": 0, "response": { "turns": [], "next_before": null, "current_mode": "executing" } },
      { "from_frames": 3, "entry_count": 5, "response": { "turns": [ … ], … } }
    ]
  },
  "paths": {
    "replay_join_at": 3,             // 回放路径：服务端发出第 3 帧之前客户端进入会话
    "reconnect_gap": [2, 4]          // 断线路径：收到 2 帧后断开，服务端发到第 4 帧时恢复；区间内的帧客户端收不到
  }
}
```

字段约定：

- `frames[].data` 原样交给客户端的 `socket.on(event, handler)`。`turn:events` 的 `data.events` 是服务端 `bridge.py` 攒批后的原始事件；控制事件（`chat:start` / `chat:end` / `system:error` / `chat:queue:updated` / `session:updated` / `workspace:files_changed` …）各占一帧。**不要**记录服务端对订阅的回放（`replayed: true` 的批次）与 ack，它们由 `FakeServer` 按下面的规则现场生成。
- `history.snapshots[].from_frames`：客户端已收到的帧数达到这个值时，`/turns` 返回这份响应（取满足条件的最后一份）。请求带 `from_entry_id` 时由 `FakeServer` 在响应上切片，找不到返回 404（与 Go 实现一致）。
- 每个样本必须保证最后一份快照是会话结束后的完整历史。

`FakeServer` 按样本推算的协议行为（与 `server/bridge.py`、`socketio_*_handlers.py` 一致）：

| 行为 | 规则 |
| --- | --- |
| `session:subscribe`（完整订阅）| 先把「上一次原始 `chat:end` 之后」的原始事件以 `{ replayed: true }` 一批重发，再回 `{ ok: true, is_running }` |
| `is_running` | 最近一次 `chat:start` 帧之后还没有 `chat:end` 帧 |
| `chat:queue:list` | 回最近一帧 `chat:queue:updated` 的快照，没有时回 revision 0 的空队列 |
| `GET /api/sessions/:id` | `status` 按最近的 `chat:start` / `chat:end` 推算 |

## 四条路径与两项附加对照

| 路径 | 做法 |
| --- | --- |
| 实时 `live` | 进入会话（空历史），逐帧收到全部 socket 帧；每帧之后等异步补数落地 |
| 历史 `history` | 全部帧发完后才进入会话，只靠 REST 历史 |
| 断线重连 `reconnect` | 收到 `reconnect_gap[0]` 帧后断开（客户端收到 `disconnect`），服务端继续发到 `reconnect_gap[1]`，恢复连接（客户端收到 `connect`），按各运行时现有的重新订阅 + 历史对账补数，再收剩余帧 |
| 回放 `replay` | 服务端先发到 `replay_join_at` 帧，客户端这时才进入会话：REST 历史 + 订阅时服务端重发当前运行的事件缓冲，再收剩余帧 |
| 附加：运行中 `checkpoint` | 在最后一轮的收尾批次之前停下，比对重连 / 回放与一直在线的客户端此刻的状态（不被运行结束后的历史对账掩盖） |
| 附加：纯流式 `stream-only` | 进入会话后 REST 一律失败，只靠流式投影的结果与历史比对 |

四路径、运行中、纯流式三项比对都用同一个语义视图（`harness.ts` 的 `SEMANTIC_FIELDS` / `semanticView`）：**`SessionState` 的全部字段减去排除表 `SESSION_STATE_EXCLUDED`**，不是手挑白名单。当前参与比对：messages、isStreaming、status、mode、errorMessage、askAnswers、agentLoops、activeCompaction、replay、queue（revision、paused、pause_reason，队列项的 id / content / status / version / position / updated_at / target_run_id / error）、viewerRole、nextBefore、loadingOlder。排除：sessionId（每次运行换新 id）、turns（原始投影，语义由 messages 覆盖）、connection（连接状态，所有会话共享）。agent-client 测试里的完整性断言枚举 `SessionState` 的所有键，新增字段没有归类时失败；内置 Web 的字段来源表 `WEB_FIELD_SOURCES` 以 `SemanticField` 为键，漏写来源时编译失败。内置 Web 在运行中与纯流式对照里另加渲染计划。运行中对照有两个停点：含最后一轮收尾批次（内置 Web 此时还没对账），以及收尾批次之前（AgentSession 在收尾批次里的原始 chat:end 上就会对账）。

比对前的归一化（`harness.ts` 的 `canonical` / `normalizeMessages`）：

- 去掉 `null` / `undefined` 字段（REST 把缺省字段写成 `null`，流式投影直接省略）；
- 去掉时间与耗时类字段：`timestamp`、`started_at`、`duration_ms`、`first_token_ms`、`stream_duration_ms`、`first_token_delivery_ms`，以及客户端自赋的 `render_id`；
- 错误气泡锚点 `error-anchor:<turn>:<Date.now()>` 去掉末尾时间；
- 消息按 `loop_name` 分组、组内保持顺序。实时投影里父回路的回合会在子回路结束后重新编号，历史按落盘顺序排；两侧渲染层都只在主列表展示 root 回路，所以回路之间的交错顺序不影响用户看到的内容。

## 已知不一致怎么登记

测试文件顶部的 `KNOWN_DEFECTS` 按「样本名 → 检查项 → 缺陷」登记，缺陷定义在 `harness.ts`（`KnownDefect`）。归一化是**成对**的（`normalizePair`）：只有一侧呈现出登记的那种缺失 / 错误形态、另一侧是正确形态时，才把缺陷一侧改成另一侧的值；两侧都有值时照常精确比较，不会把不同的真实值归成同一个。

| 缺陷 | 只放宽的情形 |
| --- | --- |
| `#3069` `TOOL_IS_ERROR_IGNORED` | 同一工具调用、同一段纯文本结果，一侧 done 一侧 error |
| `#3070` `ASK_PAUSE_OVERWRITE` | 同一提问工具调用一侧名字 / 显示名是覆盖形态 `builtin:AskUserQuestion`；回合一侧 paused 一侧 completed；参数 / 结果的 JSON 书写格式两侧按解析值重写（保值） |
| `#3071` `ROOT_ANSWER_WITHOUT_DATA` | 一侧缺某个提问的作答、另一侧有 |
| `#3072` `SESSION_ERROR_MESSAGE` | 某回路一侧有 role=error 消息、另一侧一条都没有 |
| `#3072` `ERROR_TEXT_LIVE_ONLY` | errorMessage 一侧为空、另一侧有文案 |
| `#3074` `WORKFLOW_STEP_LOOP_DESCRIPTION`（Web 测试内） | 同一工作流步骤子回路一侧是回退标题「工作流步骤」 |
| `#3060` `WORKFLOW_RUNS_LIVE_ONLY`（Web 测试内） | 仅「历史 vs 实时」一组，一侧 workflowRuns 为空 |
| `#3075` `SESSION_STATUS_NOT_FROM_HISTORY` | status 一侧为 null、另一侧为终态（两侧都有值时 completed / failed / interrupted 照常精确比较） |
| `#3076` `SESSION_STATUS_STALE_AFTER_RECONNECT` | 一侧 status=running 且不在流式、另一侧不在流式且为终态或 null |
| `#3077` `MODE_CHANGE_MARKER_ID` | 同一位置两侧都是模式切换标记且至少一侧为流式合成 id |
| `#3078` `MODE_CHANGE_DUPLICATED_ON_JOIN` | 一侧模式切换标记比另一侧多，只去掉多出的、与上一条标记内容相同的重复项（Web 另有连带的「正在生成」占位块：一侧有一侧没有） |

`expectConsistent` 同时逐条确认每项登记仍然必要（去掉它之后至少一组结果不一致）。缺陷修好时测试会失败并提示删掉登记，登记不会变成永久豁免；登记之外的任何新差异照常失败。**不要为了过测试改样本或放宽归一化。**

两侧之间「表现形式不同、不是缺陷」的差异写在 Web 测试文件的 `withoutErrorMessages` 上方注释里，比对前剔除。

## 手写样本

`samples/` 下 16 个样本覆盖：纯文本（`text`）、推理（`thinking`）、工具成功（`tool_success`）、工具失败（`tool_error`）、工具取消（`tool_cancelled`）、正文输出中取消（`stream_cancelled`）、提问未答（`ask_unanswered`）、提问已答（`ask_answered`）、计划更新（`plan_update`）、执行模式切到规划模式（`mode_switch`）、队列入队/编辑/取消/出队（`queue`）、队列立即补充 + 停止后暂停（`user_stop`）+ 接续启动失败（投递错误 + `run_failed` 暂停）（`queue_paused`）、子智能体（`subagent`）、工作流运行（`workflow_run`）、压缩（`compaction`）、错误回合（`error_turn`）。

生成方式：`generate.mjs` 用一个小 DSL 按服务端真实顺序写出 socket 帧与同一时刻落盘的 `session.jsonl` 条目（字段对照 `core/runtime/loop.py`、`host/orchestrator/chat.py`、`host/fork_resume.py`、`host/sessions/compaction/compactor.py`、`host/resources/runtime.py`、`server/bridge.py` 的实际 emit），再把每个时刻的 `session.jsonl` 交给 ba 里真实的 Go 历史处理器（`ba/internal/server/history_parity_test.go` 的 `TestHistoryTurnsFixtureEndpoint` 测试缝）拿到 `/turns` 响应原样存下。REST 快照的可见性：条目之后至少发出过一帧才可见（REST 不超前于 socket），运行结束时的对账拿不到下一轮才落盘的条目。

```bash
node web/packages/agent-client/tests/fixtures/chat-consistency/generate.mjs            # 全部
node web/packages/agent-client/tests/fixtures/chat-consistency/generate.mjs queue      # 只重生成一个
```

产物确定（固定 id 与时间戳），重复运行无 diff。改了服务端投影逻辑后重跑，diff 就是历史接口的行为变化。

## 录制样本（供录制工具输出）

录制工具在真实后端上跑一次会话，把结果按上面的 v1 格式写到 `recorded/<name>.json`，`source` 填 `recorded`。测试会自动纳入 `recorded/` 下的所有文件。

录制要求：

1. **帧**：用一个从会话开始前就完整订阅（`session:subscribe`，`event_format: "raw"`）的客户端，按收到的顺序记录所有带本会话 `session_id` 的 socket 事件，`event` 为事件名、`data` 为载荷原文。订阅应答与 `replayed: true` 的回放批次不记。`turn:events` 的 ack 回调不记。
2. **REST 快照**：至少在以下时刻各请求一次 `GET /api/sessions/:id/turns`（不带参数），`from_frames` 填**响应返回时录制客户端已收到的帧数**，`response` 存原始 JSON：开始前（`from_frames: 0`）、每个 `chat:end` 帧之后、会话完全结束后（最后一份）、以及打算用作 `replay_join_at` / `reconnect_gap[1]` 的每个位置。
3. **路径**：`replay_join_at` 选在最后一轮运行中途（`chat:start` 之后、收尾批次之前）；`reconnect_gap` 选一段跨过若干 `turn:events` 的区间，可以落在运行中，也可以让恢复点在运行结束之后。选定的位置都要有对应的 REST 快照。
4. **可选**：`history.entries` 附上会话结束时的 `session.jsonl`（脱敏后），便于排查。

脱敏规则（同一个值在帧、REST、条目里必须替换成同一个结果，否则会制造假差异）：

- 删除：token、cookie、`Authorization` 等凭据；服务端私有观测字段 `_ba_observed_monotonic_ns`、`_provider_observed_monotonic_ns`。
- 替换：`session_id`、用户 id、邮箱、手机号、主机名、内网地址、绝对路径中的用户目录，换成固定占位（如 `rec-<name>`、`user-1`、`/workspace/…`）。
- 文本：用户发言、模型正文、工具参数与结果里的业务敏感内容可以整体替换为等长或同结构的占位文本，但同一段文本在 `llm:content:delta` 拼接结果、`llm:response:done.content`、`response_blocks` 与 REST 的 `blocks` / `content` 里必须一致；JSON 字符串（工具参数、结果）替换后仍须是合法 JSON。
- 保留：所有 id（turn_id、entry id、tool_call_id、compaction_id、workflow_run_id、队列条目 id）、事件顺序、`status` / `is_error` / `kind` 等语义字段；时间戳可以整体平移，不要打乱先后。
