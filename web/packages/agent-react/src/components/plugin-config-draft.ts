import type { SessionPluginConfigSet, SessionPluginConfigState } from "@blade-hq/agent-client/internal"
import { pointerOf, pointerParts } from "./plugin-config-schema"

export type ConfigPath = (string | number)[]
export type ConfigValues = Record<string, unknown>

export function createConfigDraft(config: SessionPluginConfigState) {
  const values = structuredClone(config.values) as ConfigValues
  const retained = new Map<string, string>()
  for (const pointer of config.write_only) {
    const marker = `blade-retained-${crypto.getRandomValues(new Uint32Array(4)).join("-")}`
    retained.set(marker, pointer)
    const parts = pointerParts(pointer)
    let target = values
    for (const part of parts.slice(0, -1)) {
      if (!Object.hasOwn(target, part))
        Object.defineProperty(target, part, {
          value: {},
          enumerable: true,
          writable: true,
          configurable: true,
        })
      target = target[part] as ConfigValues
    }
    Object.defineProperty(target, parts.at(-1)!, {
      value: marker,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return { values, retained }
}

/** Array edits address the original indices because the API applies sets before removals. */
export function originalConfigPath(path: ConfigPath, removed: Set<string>): ConfigPath {
  const original: ConfigPath = []
  for (const part of path) {
    if (typeof part !== "number") {
      original.push(part)
      continue
    }
    let index = 0
    let remaining = part
    while (remaining > 0 || removed.has(pointerOf([...original, index]))) {
      if (!removed.has(pointerOf([...original, index]))) remaining--
      index++
    }
    original.push(index)
  }
  return original
}

export function configDraftOperations(
  initial: ConfigValues,
  values: ConfigValues,
  retained: Map<string, string>,
  removed: Set<string>,
): { set: SessionPluginConfigSet[]; remove: string[] } {
  const set: SessionPluginConfigSet[] = []
  const remove = new Set(removed)
  const visit = (before: unknown, after: unknown, path: ConfigPath) => {
    const pointer = pointerOf(path)
    if (typeof after === "string" && retained.has(after)) {
      if (retained.get(after) !== pointer) throw new Error("保留字段的位置发生变化，请重新打开配置")
      return
    }
    if (after === undefined) {
      if (before !== undefined) remove.add(pointer)
      return
    }
    if (Array.isArray(after)) {
      const previous = Array.isArray(before) ? before : []
      if (!after.length && !previous.length) {
        if (!Array.isArray(before)) set.push({ path: pointer, value: [] })
        return
      }
      let originalIndex = 0
      for (const item of after) {
        while (removed.has(pointerOf([...path, originalIndex]))) originalIndex++
        visit(previous[originalIndex], item, [...path, originalIndex++])
      }
      for (; originalIndex < previous.length; originalIndex++)
        remove.add(pointerOf([...path, originalIndex]))
      return
    }
    if (after !== null && typeof after === "object") {
      const previous =
        before !== null && typeof before === "object" && !Array.isArray(before)
          ? (before as ConfigValues)
          : {}
      const next = after as ConfigValues
      const keys = new Set([...Object.keys(previous), ...Object.keys(next)])
      if (
        Object.values(next).every((value) => value === undefined) &&
        path.length &&
        (before === null || typeof before !== "object" || Array.isArray(before))
      )
        set.push({ path: pointer, value: {} })
      for (const key of keys) visit(previous[key], next[key], [...path, key])
      return
    }
    if (!Object.is(before, after)) set.push({ path: pointer, value: after })
  }
  visit(initial, values, [])
  // Children and high array indices must be removed first so sibling indices remain valid.
  const removals = [...remove].sort((a, b) => {
    const left = pointerParts(a)
    const right = pointerParts(b)
    if (left.length !== right.length) return right.length - left.length
    return b.localeCompare(a, "en", { numeric: true })
  })
  return { set, remove: removals }
}
