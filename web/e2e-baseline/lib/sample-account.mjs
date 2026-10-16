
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
  if (me.is_admin !== false) return "当前账号是管理员，或 /api/auth/me 没有给出 is_admin=false"
  const roles = [me.role, ...(Array.isArray(me.roles) ? me.roles : [])].filter(Boolean).map((r) => String(r).toLowerCase())
  if (roles.some((role) => ADMIN_ROLES.has(role))) return "当前账号带管理员角色"
  return null
}
