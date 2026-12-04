const REFERENCE_LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ"
const STORAGE_PREFIX = "ba.recharge.pending_reference."

function userTail(userId: string): string {
  return userId.replaceAll("-", "").slice(-4).padStart(4, "0")
}

export function createRechargeReference(userId: string): string {
  const tail = userTail(userId)
  const suffix = Array.from({ length: 4 }, () =>
    REFERENCE_LETTERS.charAt(Math.floor(Math.random() * REFERENCE_LETTERS.length)),
  ).join("")
  return `BA充值 ${tail} ${suffix}`
}

export function isValidRechargeReference(userId: string, value: string): boolean {
  const parts = value.split(" ")
  return parts.length === 3 && parts[0] === "BA充值" && parts[1] === userTail(userId) && /^[A-HJKMNP-Z]{4}$/.test(parts[2])
}

function storageKey(userId: string): string {
  return `${STORAGE_PREFIX}${userId}`
}

export function loadPendingRechargeReference(userId: string): string {
  try {
    const saved = window.localStorage.getItem(storageKey(userId))
    if (saved && isValidRechargeReference(userId, saved)) return saved
  } catch { /* 隐私模式或存储不可用时回退内存生成 */ }
  return rotatePendingRechargeReference(userId)
}

export function rotatePendingRechargeReference(userId: string): string {
  const next = createRechargeReference(userId)
  try {
    window.localStorage.setItem(storageKey(userId), next)
  } catch { /* ignore */ }
  return next
}

export function clearPendingRechargeReference(userId: string): void {
  try {
    window.localStorage.removeItem(storageKey(userId))
  } catch { /* ignore */ }
}
