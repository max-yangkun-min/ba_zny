/** 思考档位的业务中文名。API 仍发送英文档位值，这里只负责展示。 */
const REASONING_LEVEL_LABELS: Record<string, string> = {
  off: "关",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最高",
}

export function reasoningLevelLabel(level: string): string {
  return REASONING_LEVEL_LABELS[level] ?? level
}
