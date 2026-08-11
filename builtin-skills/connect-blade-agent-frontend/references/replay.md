# 会话回放

拿一段已经聊完的会话当素材重演一遍：照着当时的问题问，就按倍速重现当时的回复和工具调用，**不调用模型**。用于演示和彩排——离线可跑、不花钱、不会临场翻车。

只有用户明确要"演示模式""彩排""重放之前的对话"时才做这一节，普通 AI 助手接入不需要。

## 三步进入回放

回放**不是把当前会话切成回放模式**，而是派生一个新会话，源会话原样不动。下面 `sourceId` 是素材会话，`replayId` 是新建出来、用户实际操作的那个：

```ts
// 1. 先问能不能拿它当素材（有并行子智能体、运行快照不完整的不行）
const { supported, reason } = await client.sessions.getReplayPreview(sourceId)
if (!supported) return showError(reason)   // reason 是中文原因，直接展示

// 2. 派生——这一步才是"进入回放"，返回全新的会话 id
const { session_id: replayId } = await client.sessions.startReplaySession(sourceId)

// 3. 连上它，一出生就带回放状态
const replaySession = await client.sessions.connect(replayId)
replaySession.getState().replay
// → { isReplay: true, speed: 5, sourceSessionId: sourceId }
```

不传倍速时用 `DEFAULT_REPLAY_SPEED`（5x）。倍速只有 `1 | 2 | 5`。

## 连上之后不会自动播

它跟用户对台词，不是放录像：

```ts
await replaySession.send("帮我查下当前目录")   // 和录制的下一句意思一致 → 重现当时的回复
await replaySession.send("今天天气怎么样")     // 对不上 → 抛 replayMismatch 等决定
```

所以演示流程是：**提前用真实对话录一遍，演示时照着源会话的问题问**。把源会话的问题列表显示在界面上，演示者照着念，是很实用的一个设计。

## 状态与控制

回放状态在会话快照里，跟着 `subscribe` 走，不用自己拉：

```ts
const state = replaySession.getState()
state.replay      // { isReplay, speed, sourceSessionId } | null（不是回放会话时为 null）
state.viewerRole  // "viewer" 表示只读，改不动回放，据此禁用控件

await replaySession.setReplaySpeed(2)
await replaySession.exitReplay()   // 退出回放，之后的对话真的调模型
```

连接时会一并拉好初始状态，第一帧就知道在不在回放，不会先渲染成普通对话再跳变。

## 输入对不上时

服务端推 `replayMismatch`，**必须在事件里给出决定**，否则默认静默转成真实运行：

```ts
replaySession.on("replayMismatch", ({ expectedMessage, actualMessage, respond }) => {
  // expectedMessage 是录制的下一句，显示出来让演示者选
  respond("keep_replay")        // 按录制内容继续演
  // respond("continue_replay") // 从这里转真实运行，后面不再回放
})
```

只有最先注册的处理器会收到。

## 必须告诉用户的两件事

**回放会重新执行工具。** 不调模型，但录制里的每个工具调用都会用原参数真跑一遍。文件和命令落在回放会话自己的工作区里，是隔离的；但**发邮件、调支付、写数据库、`git push`、调第三方 API 这些没有隔离，回放一次就再发生一次**。拿真实业务对话当素材前先确认这一点。

**工具执行失败会被静默吞掉，界面显示的始终是录制时的结果。** 这是为了演示不中断，但意味着现场看起来一切正常、实际环境里可能什么都没发生。不要拿回放当"验证环境还能跑"的手段。

## React

用现成的 `<ChatView sessionId={replayId} />` 就够了，状态条、倍速、退出、冲突卡片都自带。自建 UI 用 `useReplay()`：

```tsx
// 源会话页面：提供"开始回放"入口
const { session: sourceSession } = useAgentSession(sourceId)
const source = useReplay(sourceSession)
source.canReplay                             // false 时 source.unsupportedReason 可直接展示
const replayId = await source.startReplay()  // 返回新会话 id，路由过去

// 回放会话页面：状态与控制
const { session: replaySession } = useAgentSession(replayId)
const replay = useReplay(replaySession)
replay.isReplay / replay.speed / replay.canControl / replay.mismatch
```

配套组件 `<ReplayBar>` 和 `<ReplayMismatchPrompt>` 直接接 `useReplay()` 的返回值。

## Vue / 原生 HTML

`agent-client` 是框架无关的，上面除 React 一节外都能直接用。Vue 接 `shallowRef`：

```ts
const state = shallowRef(replaySession.getState())
replaySession.subscribe(() => (state.value = replaySession.getState()))
// 模板里 state.value.replay?.isReplay / .speed
```
