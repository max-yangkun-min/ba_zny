export const GROUP_EXPANDED_STORAGE_KEY = "blade-chat-groups-expanded"
export const SESSION_DRAG_TYPE = "application/x-blade-session-id"

export function getBrowserLocalStorage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage
  } catch {
    return undefined
  }
}

export function readExpandedGroupIds(
  storage: Pick<Storage, "getItem"> | undefined,
): Set<string> {
  try {
    const value = JSON.parse(storage?.getItem(GROUP_EXPANDED_STORAGE_KEY) ?? "[]")
    return new Set(
      Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string")
        : [],
    )
  } catch {
    return new Set()
  }
}

export function writeExpandedGroupIds(
  storage: Pick<Storage, "setItem"> | undefined,
  groupIds: Set<string>,
) {
  try {
    storage?.setItem(GROUP_EXPANDED_STORAGE_KEY, JSON.stringify([...groupIds]))
  } catch {
    // Expansion state is a best-effort preference and must not affect rendering.
  }
}
