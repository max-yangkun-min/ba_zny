// mockState 的读写与声明式改动。所有交互都靠它就地改内存态、再重渲染——纯前端假数据。
import type { Mutation } from '@/components/elite-design/studio/spec/schema'

type Obj = Record<string, unknown>

export const clone = <T>(v: T): T =>
  typeof structuredClone === 'function' ? structuredClone(v) : (JSON.parse(JSON.stringify(v)) as T)

function getParent(root: Obj, path: string): { parent: Obj; key: string } {
  const parts = path.split('.')
  const key = parts.pop()!
  let cur: unknown = root
  for (const p of parts) {
    if (cur == null) break
    cur = (cur as Obj)[p]
  }
  return { parent: (cur as Obj) ?? {}, key }
}

function readPath(root: Obj, path: string): unknown {
  let cur: unknown = root
  for (const p of path.split('.')) {
    if (cur == null) return undefined
    cur = (cur as Obj)[p]
  }
  return cur
}

export function applyMutation(state: Obj, m: Mutation): Obj {
  const next = clone(state)
  const { parent, key } = getParent(next, m.path)
  switch (m.op) {
    case 'set':
      parent[key] = m.value
      break
    case 'inc':
      parent[key] = (Number(parent[key]) || 0) + (typeof m.value === 'number' ? m.value : 1)
      break
    case 'toggle':
      parent[key] = !parent[key]
      break
    case 'push': {
      const arr = Array.isArray(parent[key]) ? (parent[key] as unknown[]) : []
      arr.push(m.value)
      parent[key] = arr
      break
    }
    case 'remove': {
      const arr = Array.isArray(parent[key]) ? (parent[key] as unknown[]) : []
      if (typeof m.value === 'number') arr.splice(m.value, 1)
      else arr.pop()
      parent[key] = arr
      break
    }
  }
  return next
}

export const applyMutations = (state: Obj, muts: Mutation[] | undefined): Obj =>
  (muts ?? []).reduce((acc, m) => applyMutation(acc, m), state)

export { readPath }
