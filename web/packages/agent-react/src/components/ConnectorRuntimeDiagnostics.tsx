import type { ConnectorDiagnostics } from "@blade-hq/agent-client"

const channelLabels: Record<string, string> = {
  "channel.connecting": "开始连接飞书", "channel.connected": "飞书连接已建立",
  "channel.reconnecting": "正在重新连接飞书", "channel.disconnected": "飞书连接已断开",
  "channel.receiver_error": "消息接收发生错误", "channel.warning": "接收通道产生警告",
  "channel.error": "接收通道发生错误", "message.received": "已记录收到飞书消息",
}
const deliveryLabels: Record<string, string> = {
  ready: "等待投递", delivering: "正在投递", retry_wait: "等待重试",
  accepted: "接收端已确认", dead_letter: "已停止重试，需要处理", cancelled: "已取消",
  waiting_condition: "等待投递条件", expired_unknown: "已过期，结果未知", leased: "正在处理",
}
const time = (value: number) => value > 0 ? new Date(value).toLocaleString() : "暂无记录"
const channelLabel = (value: string) => channelLabels[value] ?? (value ? "尚未识别的通道记录" : "尚无通道记录")
const deliveryLabel = (value: string) => deliveryLabels[value] ?? "尚未识别的投递状态"

/** These are SW's persisted observations, never an inferred connectivity check. */
export function ConnectorRuntimeDiagnostics({ runtime }: { runtime: NonNullable<ConnectorDiagnostics["runtime"]> }) {
  if ("last_sync_at_ms" in runtime) return <section aria-label="邮箱同步记录" className="space-y-3 rounded-lg border p-3 text-xs">
    <p className="font-medium">邮箱同步记录</p>
    <p>最近同步时间：{time(runtime.last_sync_at_ms)}</p>
    <p>连续同步失败次数：{runtime.consecutive_failures}</p>
    {runtime.next_retry_at_ms > 0 && <p>下次重试时间：{time(runtime.next_retry_at_ms)}</p>}
    <p>以上是 SuperWork 保存的邮箱同步记录，不能据此确认消息已送达助手。</p>
  </section>
  return <section aria-label="消息接收与投递记录" className="space-y-3 rounded-lg border p-3 text-xs">
    <p className="font-medium">消息接收与投递记录</p>
    <p>通道最近记录：{channelLabel(runtime.channel_state)}</p>
    <p>最近收到事件：{time(runtime.last_event_at_ms)}</p>
    <p>以下是 SuperWork 保存的记录；没有投递记录时，尚不能确认消息已送达助手。</p>
    <details>
      <summary className="cursor-pointer">接收通道记录（{runtime.channel_events.length}）</summary>
      {runtime.channel_events.length ? <ol className="space-y-2 pt-2">{runtime.channel_events.map(event => <li key={event.trace_id} className="space-y-1">
        <p>{channelLabel(event.type)} · {time(event.at_ms)}</p>
        <p className="break-all">排查编号：{event.trace_id}</p>
      </li>)}</ol> : <p>暂无接收通道记录。</p>}
    </details>
    <details>
      <summary className="cursor-pointer">消息投递记录（{runtime.deliveries.length}）</summary>
      {runtime.deliveries.length ? <ol className="space-y-2 pt-2">{runtime.deliveries.map(delivery => <li key={delivery.delivery_id} className="space-y-1">
        <p>{deliveryLabel(delivery.status)} · 已尝试 {delivery.attempt} 次</p>
        <p className="break-all">投递编号：{delivery.delivery_id}</p>
        <p>创建时间：{time(delivery.created_at_ms)}</p>
        {["ready", "retry_wait", "waiting_condition"].includes(delivery.status) && delivery.next_at_ms > 0 && <p>下次处理时间：{time(delivery.next_at_ms)}</p>}
      </li>)}</ol> : <p>暂无消息投递记录。</p>}
    </details>
    <details>
      <summary className="cursor-pointer">逐次投递尝试（{runtime.delivery_attempts.length}）</summary>
      {runtime.delivery_attempts.length ? <ol className="space-y-2 pt-2">{runtime.delivery_attempts.map(attempt => <li key={attempt.id} className="space-y-1">
        <p>第 {attempt.attempt} 次 · {deliveryLabel(attempt.status)}</p>
        <p className="break-all">投递编号：{attempt.delivery_id}</p>
        <p>开始：{time(attempt.started_at_ms)}；结束：{time(attempt.finished_at_ms)}</p>
      </li>)}</ol> : <p>暂无投递尝试记录。</p>}
    </details>
  </section>
}
