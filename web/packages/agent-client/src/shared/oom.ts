/** 沙盒因内存超限被杀（退出码 137）时展示给用户的说明。实时 system:error 与历史恢复共用。 */
export const OOM_MESSAGE = "沙盒内存使用超出限制，已自动重启。如果经常触发，可以联系管理员调整额度。"

// ASCII 关键词用 \b；中文"退出码"不能依赖 \b（CJK 在 JS 正则里不算 word），
// 137 两端用 (?<!\d)(?!\d) 锚定，避免 1370 之类误判。
const OOM_KEYWORDS_RE = /(?:\b(?:exit_code|ExitedWith|exited with)|退出码)\D*(?<!\d)137(?!\d)/i

export function isOomText(value: unknown): boolean {
  return typeof value === "string" && OOM_KEYWORDS_RE.test(value)
}

/** 错误说明的展示文案：内存超限换成友好说明，其余原样。实时与历史两条路径都要经过它，才能对得上。 */
export function userFacingErrorText(message: string): string {
  return isOomText(message) ? OOM_MESSAGE : message
}
