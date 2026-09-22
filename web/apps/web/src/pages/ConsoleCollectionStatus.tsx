export function ConsoleCollectionStatus({
  status,
  pending = 0,
  failed = false,
}: {
  status?: string
  pending?: number
  failed?: boolean
}) {
  const unavailable =
    failed || status === "unavailable" || status === "resources_unavailable"
  const ready = status === "ready" && pending === 0
  const color = unavailable ? "red" : ready ? "green" : "yellow"
  const health =
    failed || status === "unavailable"
      ? "统计采集暂不可用"
      : status === "resources_unavailable"
        ? "沙盒资源采集暂不可用，业务指标仍按已采集记录展示"
        : pending > 0 || status === "catching_up"
          ? "统计同步中，当前显示已采集数量"
          : ready
            ? "统计采集正常"
            : !status || status === "starting"
              ? "正在准备统计"
              : "统计更新延迟，当前显示上次采集结果"
  const description =
    pending > 0 ? `${health}；还有 ${pending} 个会话待补齐` : health

  return (
    <span
      className={`console-collection-status is-${color}`}
      role="img"
      aria-label={description}
      title={description}
    />
  )
}
