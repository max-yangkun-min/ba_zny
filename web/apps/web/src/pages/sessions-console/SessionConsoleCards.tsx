import { BladeApiError } from "@blade-hq/agent-client"
import { stopConsoleSession } from "@/agent/api/sessions"
import { reasoningLevelLabel } from "@blade-hq/agent-react/rich-input"
import { useMutation } from "@tanstack/react-query"
import { ArrowUpRight, Square } from "lucide-react"
import { useEffect } from "react"
import type {
  ConsoleCard,
  ConsoleSnapshot,
  SandboxResource,
} from "../session-console-api"
import { MonitorHousing, RollingNumber, number, bytes } from "../console-visuals"

export const labels: Record<string, string> = {
  live: "运行中",
  stale: "未在运行",
  waiting: "等待输入",
  completed: "已完成",
  failed: "失败",
  interrupted: "已中断",
}
export const staleDescription = "当前没有正在执行的任务，可能尚未开始或运行已中断；对话记录仍保留。"

function duration(seconds: number) {
  const total = Math.max(0, Math.floor(seconds))
  return `${Math.floor(total / 3600)
    .toString()
    .padStart(2, "0")}:${Math.floor((total % 3600) / 60)
    .toString()
    .padStart(2, "0")}:${(total % 60).toString().padStart(2, "0")}`
}

export function Summary({ data }: { data: ConsoleSnapshot }) {
  const backfilling =
    !!data.backfilling_sessions || data.status === "catching_up"
  const stats = [
    ["展示会话", data.total, "个"],
    ["实时运行", data.live, "个"],
    [
      "近一分钟平均生成速度",
      data.totals.calls === 0 ? null : data.totals.tokens_per_second,
      "Token/s",
    ],
    [
      data.totals.estimated_turns ? "累计轮次 · 含历史估算" : "累计完成轮次",
      backfilling && !data.totals.completed_turns
        ? null
        : data.totals.completed_turns,
      "轮",
    ],
    [
      "累计产物",
      backfilling && !data.totals.artifact_files
        ? null
        : data.totals.artifact_files,
      "份",
    ],
  ] as const
  return (
    <>
      <div className="console-summary">
        {stats.map(([label, value, unit]) => (
          <div key={label}>
            <span>{label}</span>
            <strong>
              <RollingNumber value={number(value, 1)} />
              <small>{unit}</small>
            </strong>
          </div>
        ))}
      </div>
    </>
  )
}
export function Computer({
  item,
  resources,
  presentation,
  elapsedExtra,
  animate,
  currentUserId,
  admin,
  onRefresh,
  navigate,
}: {
  item: ConsoleCard
  resources: Record<string, SandboxResource>
  presentation: boolean
  elapsedExtra: number
  animate: boolean
  currentUserId?: string
  admin: boolean
  onRefresh: () => void
  navigate: (path: string) => void
}) {
  const resource = resources[item.resource_ids[0]]
  return (
    <article
      className={`console-computer state-${item.run_state}${animate && item.run_state === "live" ? " is-animating" : ""}`}
      aria-label={presentation ? item.number : item.intent || item.number}
    >
      <MonitorHousing
        actions={
          <SessionActions
            item={item}
            currentUserId={currentUserId}
            admin={admin}
            onRefresh={onRefresh}
            navigate={navigate}
          />
        }
      >
        <div className="computer-title">
          <span className="computer-light" />
          <span title={presentation ? item.number : item.intent || item.number}>
            {presentation ? item.number : item.intent || item.number}
          </span>
          <small className="computer-status" title={item.run_state === "stale" ? staleDescription : undefined}>
            {labels[item.run_state] ?? "状态未知"}
            {item.run_state === "live" && (
              <span className="computer-elapsed" title="本轮运行时长">
                <RollingNumber
                  value={duration(
                    item.elapsed_seconds +
                      (Number.isFinite(elapsedExtra) ? elapsedExtra : 0),
                  )}
                />
              </span>
            )}
          </small>
        </div>
        <div className="computer-identity">
          <span title={item.display_name || item.username}>
            {presentation
              ? "匿名会话"
              : item.display_name || item.username || "未知用户"}
          </span>
          <span title={item.model}>
            {presentation ? "" : item.model || "默认模型"}
          </span>
          <span>
            {presentation
              ? ""
              : `思考：${item.reasoning_level === "default" ? "模型默认" : item.reasoning_level ? reasoningLevelLabel(item.reasoning_level) : "未记录"}`}
          </span>
        </div>
        <div className="computer-screen">
          <div className="computer-rate">
            <span title="近一分钟成功请求的真实输出 Token 总和除以对应生成耗时总和">
              近一分钟平均生成速度
            </span>
            <strong>
              <RollingNumber
                value={
                  item.metrics.calls === 0
                    ? "—"
                    : number(item.metrics.tokens_per_second, 1)
                }
              />
              <small>Token/s</small>
            </strong>
            <span>{item.metrics.decode_samples} 个有效请求样本</span>
          </div>
          <span className="computer-sample-note">
            {item.backfilling
              ? "历史补采中 · 累计数尚未完整"
              : item.incomplete
                ? "部分历史缺少统计信息"
                : item.metrics.calls === 0
                  ? "暂无已完成调用样本"
                  : item.metrics.usage_samples < item.metrics.calls
                    ? "部分调用缺少 Token 用量"
                    : "基于已完成调用，非实时速度"}
          </span>
          <div className="computer-counters">
            <span>
              {item.metrics.estimated_turns
                ? "累计轮次 · 含估算"
                : "累计完成轮次"}
              <b>
                <RollingNumber
                  value={
                    (item.backfilling || item.incomplete) &&
                    !item.metrics.completed_turns
                      ? "—"
                      : number(item.metrics.completed_turns)
                  }
                />
              </b>
            </span>
            <span>
              累计产物
              <b>
                <RollingNumber
                  value={
                    (item.backfilling || item.incomplete) &&
                    !item.metrics.artifact_files
                      ? "—"
                      : number(item.metrics.artifact_files)
                  }
                />
              </b>
            </span>
            <span>
              近一分钟调用
              <b>
                <RollingNumber value={number(item.metrics.calls)} />
              </b>
            </span>
          </div>
          <div className="computer-resource">
            {resource ? (
              <>
                <div>
                  <span>
                    {resource.sessions > 1
                      ? `共享沙盒 · ${resource.sessions} 个会话`
                      : "沙盒资源"}
                    {item.resource_ids.length > 1
                      ? ` · 共 ${item.resource_ids.length} 台`
                      : ""}
                  </span>
                  <span>{resource.stale ? "已过期" : ""}</span>
                </div>
                <div>
                  <span>
                    CPU <RollingNumber value={number(resource.cpu_cores, 1)} />{" "}
                    核
                  </span>
                  <span>
                    内存 <RollingNumber value={bytes(resource.memory_bytes)} />{" "}
                    /{" "}
                    {!resource.memory_limit_known
                      ? "—"
                      : resource.memory_limit_bytes == null
                        ? "未限制"
                        : bytes(resource.memory_limit_bytes)}
                  </span>
                </div>
                {resource.memory_limit_known &&
                  resource.memory_limit_bytes != null &&
                  resource.memory_limit_bytes > 0 &&
                  resource.memory_bytes != null && (
                    <div className="computer-memory-track" aria-hidden="true">
                      <span
                        style={{
                          width: `${Math.min(100, Math.max(0, (resource.memory_bytes / resource.memory_limit_bytes) * 100))}%`,
                        }}
                      />
                    </div>
                  )}
                <div>
                  <span>读取 {bytes(resource.read_bytes_s)}/s</span>
                  <span>写入 {bytes(resource.write_bytes_s)}/s</span>
                </div>
              </>
            ) : (
              <span>未关联到可采集沙盒</span>
            )}
          </div>
        </div>
      </MonitorHousing>
    </article>
  )
}

export function SessionActions({
  item,
  currentUserId,
  admin,
  onRefresh,
  navigate,
}: {
  item: ConsoleCard
  currentUserId?: string
  admin: boolean
  onRefresh: () => void
  navigate: (path: string) => void
}) {
  const stop = useMutation({
    mutationFn: () => stopConsoleSession(item.id!),
    onSuccess: onRefresh,
  })
  useEffect(() => {
    if (item.run_state !== "live") stop.reset()
  }, [item.run_state, stop.reset])
  if (!item.id) return null
  const own = !admin || item.user_id === currentUserId
  return (
    <div className="computer-actions">
      {own && (
        <button type="button" onClick={() => navigate(`/chat/${item.id}`)}>
          <ArrowUpRight size={13} />
          进入会话
        </button>
      )}
      {(admin || own) && item.run_state === "live" && (
        <button
          type="button"
          disabled={stop.isPending || stop.isSuccess}
          onClick={() => stop.mutate()}
        >
          <Square size={12} />
          {stop.isPending || stop.isSuccess ? "正在停止…" : "停止运行"}
        </button>
      )}
      {stop.isError && (
        <span role="alert">
          {stop.error instanceof BladeApiError && stop.error.status === 403
            ? "没有停止此会话的权限"
            : "停止失败，请重试"}
        </span>
      )}
    </div>
  )
}
