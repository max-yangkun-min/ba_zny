// A random value scoped to this tab lets the write response own its admin
// query refresh. Other tabs still refresh when they receive the broadcast.
let tabOrigin: string | undefined

export function unitWriteInit(): RequestInit {
  tabOrigin ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("")
  return { headers: { "X-Blade-Unit-Change-Origin": tabOrigin } }
}

export function isLocalUnitChange(origin?: string | null): boolean {
  return tabOrigin !== undefined && origin === tabOrigin
}
