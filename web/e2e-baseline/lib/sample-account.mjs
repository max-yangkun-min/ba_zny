// 录会话样本的账号守卫。写成 .mjs 是为了能用 node --test 单独验证。
//
// 会话样本收录任意帧和历史（模型正文、工具结果、上下文注入），靠脱敏规则枚举敏感内容永远补不全。
// 所以从数据来源上限制：只有专门建的合成账号（普通权限，没有记忆、API Key、私有项目、外部凭据）
// 录出来的会话才允许写成样本。脱敏器只作兜底。

const ADMIN_ROLES = new Set(["admin", "superadmin", "super_admin", "owner"])

/**
 * 返回不能写样本的原因；可以写时返回 null。
 * @param {{ username?: string, is_admin?: boolean, role?: string, roles?: string[] } | null} me  /api/auth/me 的结果
 * @param {string | undefined} expected  BASELINE_SAMPLE_ACCOUNT
 */
export function sampleAccountProblem(me, expected) {
  if (!expected) return "没有配置 BASELINE_SAMPLE_ACCOUNT（录样本用的合成账号）"
  if (!me || typeof me !== "object") return "拿不到当前账号信息（/api/auth/me）"
  if (me.username !== expected) return "当前登录的不是 BASELINE_SAMPLE_ACCOUNT 指定的合成账号"
  // 必须明确不是管理员：字段缺失也按不满足处理
  if (me.is_admin !== false) return "当前账号是管理员，或 /api/auth/me 没有给出 is_admin=false"
  const roles = [me.role, ...(Array.isArray(me.roles) ? me.roles : [])].filter(Boolean).map((r) => String(r).toLowerCase())
  if (roles.some((role) => ADMIN_ROLES.has(role))) return "当前账号带管理员角色"
  return null
}
