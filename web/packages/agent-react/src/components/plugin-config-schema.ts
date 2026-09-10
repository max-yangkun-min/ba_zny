import type { SessionPluginConfigState } from "@blade-hq/agent-client"

/**
 * JSON Schema (Draft 2020-12) support surface for the shared plugin form.
 *
 * The platform validates with the full standard validator; the form only
 * renders the constructs it can render honestly. Anything outside this list is
 * reported with a located reason instead of being dropped or downgraded to a
 * raw JSON editor — "不支持的呈现明确报错，不静默丢字段".
 */
export type JsonSchema = Record<string, unknown>

export interface Discriminator {
  key: string
  label: string
  options: { value: string; label: string }[]
}

const REF_PREFIX = "#/"
const MAX_REF_DEPTH = 16

function asSchema(value: unknown): JsonSchema | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonSchema) : null
}

export function pointerOf(parts: (string | number)[]): string {
  if (!parts.length) return "/"
  return parts
    .map((part) => `/${String(part).replace(/~/g, "~0").replace(/\//g, "~1")}`)
    .join("")
}

export function pointerParts(pointer: string): string[] {
  return pointer === "" ? [] : pointer.slice(1).split("/").map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"))
}

function refTarget(root: JsonSchema, reference: string): JsonSchema | null {
  if (!reference.startsWith(REF_PREFIX)) return null
  let current: unknown = root
  for (const part of reference.slice(2).split("/")) {
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~")
    if (!current || typeof current !== "object") return null
    current = (current as Record<string, unknown>)[key]
  }
  return asSchema(current)
}

/** Follow intra-document `$ref` chains. Package-relative refs are refused. */
export function resolveNode(root: JsonSchema, node: JsonSchema): JsonSchema | null {
  let current = node
  for (let depth = 0; depth < MAX_REF_DEPTH; depth += 1) {
    const reference = current.$ref
    if (typeof reference !== "string") return current
    const target = refTarget(root, reference)
    if (!target) return null
    const { $ref: _, ...siblings } = current
    if (Object.entries(siblings).some(([key, value]) => key in target && JSON.stringify(target[key]) !== JSON.stringify(value))) return null
    current = Object.keys(siblings).length ? { ...target, ...siblings } : target
  }
  return null
}

export function nodeTypes(node: JsonSchema): string[] {
  const type = node.type
  if (typeof type === "string") return [type]
  if (Array.isArray(type)) return type.filter((item): item is string => typeof item === "string")
  if (node.properties) return ["object"]
  if (node.items) return ["array"]
  if (node.enum || node.const !== undefined) return []
  return []
}

export function isSecret(node: JsonSchema): boolean {
  return node.writeOnly === true
}

export function optionsOf(node: JsonSchema): { value: unknown; label: string }[] | null {
  if (Array.isArray(node.enum)) {
    return node.enum.map((value) => ({ value, label: String(value) }))
  }
  if (node.const !== undefined) {
    return [{ value: node.const, label: String(node.const) }]
  }
  return null
}

export function labelOf(node: JsonSchema, fallback: string): string {
  const title = node.title
  if (typeof title === "string" && title.trim()) return title.trim()
  return fallback
}

export function hintOf(node: JsonSchema): string | null {
  const description = node.description
  return typeof description === "string" && description.trim() ? description.trim() : null
}

const UNSUPPORTED_KEYWORDS = [
  "allOf",
  "anyOf",
  "not",
  "if",
  "then",
  "else",
  "patternProperties",
  "dependentSchemas",
  "propertyNames",
  "unevaluatedProperties",
  "unevaluatedItems",
  "$dynamicRef",
  "$dynamicAnchor",
  "contains",
  "minContains",
  "maxContains",
  "prefixItems",
] as const

/**
 * Whether a branch keyword can be rendered, and why not when it cannot.
 *
 * `oneOf` is supported only in the shape a login form actually needs: every
 * branch pins the same discriminator property with `const`. Anything else would
 * mean guessing which fields to show.
 */
export function unsupportedReason(root: JsonSchema, node: JsonSchema, pointer = "/", ancestors = new Set<JsonSchema>()): string | null {
  const resolved = resolveNode(root, node)
  if (!resolved) {
    return `${pointer} 使用了平台无法在表单里解析的引用（只支持同一份声明内的 #/ 引用）`
  }
  if (ancestors.has(resolved) || ancestors.size >= 64) return `${pointer} 使用了递归或过深声明，无法呈现有限表单`
  const visited = new Set(ancestors).add(resolved)
  for (const keyword of UNSUPPORTED_KEYWORDS) {
    if (keyword in resolved) {
      return `${pointer} 使用了平台暂不支持在表单里呈现的写法：${keyword}`
    }
  }
  if ("additionalProperties" in resolved && asSchema(resolved.additionalProperties)) {
    return `${pointer} 使用了 additionalProperties 声明，表单无法确定字段集合`
  }
  if ("oneOf" in resolved && !discriminatorOf(root, resolved)) {
    return `${pointer} 的 oneOf 分支没有共同的固定取值字段，表单无法判断该显示哪一组`
  }
  const types = nodeTypes(resolved).filter((type) => type !== "null")
  if (types.length > 1 || (nodeTypes(resolved).includes("null") && types.some((type) => ["object", "array", "boolean"].includes(type)))) {
    return `${pointer} 使用了表单暂不支持的类型组合`
  }
  if (resolved.writeOnly === true && types.length && !types.includes("string")) {
    return `${pointer} 的秘密字段暂只支持文本类型`
  }
  const properties = asSchema(resolved.properties)
  if (properties) {
    for (const [name, child] of Object.entries(properties)) {
      const childSchema = asSchema(child)
      if (!childSchema) return `${pointer}/${name} 使用了表单暂不支持的布尔声明`
      const reason = unsupportedReason(root, childSchema, `${pointer === "/" ? "" : pointer}/${name}`, visited)
      if (reason) return reason
    }
  }
  if (Array.isArray(resolved.oneOf)) {
    for (const branch of resolved.oneOf) {
      const branchSchema = asSchema(branch)
      if (!branchSchema) continue
      const branchProperties = asSchema(branchSchema.properties)
      if (branchProperties && Object.keys(branchProperties).some((key) => !properties || !Object.hasOwn(properties, key))) {
        return `${pointer} 的分支字段需要在公共 properties 中声明后才能呈现`
      }
      const reason = unsupportedReason(root, branchSchema, pointer, visited)
      if (reason) return reason
    }
  }
  const items = asSchema(resolved.items)
  if (items) {
    const reason = unsupportedReason(root, items, `${pointer}/[]`, visited)
    if (reason) return reason
  }
  return null
}

/**
 * The switch a form can render: a property every `oneOf` branch pins with
 * `const`, declared with an `enum` (or `const`) in `properties`.
 */
export function discriminatorOf(root: JsonSchema, node: JsonSchema): Discriminator | null {
  const resolved = resolveNode(root, node)
  const branches = resolved?.oneOf
  if (!Array.isArray(branches) || !branches.length) return null
  let key: string | null = null
  for (const branch of branches) {
    const branchSchema = resolveNode(root, asSchema(branch) ?? {})
    const properties = branchSchema ? asSchema(branchSchema.properties) : null
    if (!properties) return null
    const pinned = Object.entries(properties).filter(([, value]) => {
      const child = asSchema(value)
      return child ? child.const !== undefined : false
    })
    if (pinned.length !== 1) return null
    const [pinnedKey] = pinned[0]
    if (key !== null && key !== pinnedKey) return null
    key = pinnedKey
  }
  if (key === null) return null
  const declared = asSchema(resolveNode(root, node)?.properties)?.[key]
  const declaredSchema = asSchema(declared)
  const options = declaredSchema ? optionsOf(declaredSchema) : null
  if (!options?.length) return null
  return {
    key,
    label: declaredSchema ? labelOf(declaredSchema, key) : key,
    options: options.map((option) => ({ value: String(option.value), label: option.label })),
  }
}

function branchFor(root: JsonSchema, node: JsonSchema, key: string, value: unknown): JsonSchema | null {
  const resolved = resolveNode(root, node)
  const branches = resolved?.oneOf
  if (!Array.isArray(branches)) return null
  for (const branch of branches) {
    const branchSchema = resolveNode(root, asSchema(branch) ?? {})
    const pinned = branchSchema ? asSchema(asSchema(branchSchema.properties)?.[key]) : null
    if (pinned && String(pinned.const) === String(value)) return branchSchema
  }
  return null
}

function allBranches(root: JsonSchema, node: JsonSchema): JsonSchema[] {
  const branches = resolveNode(root, node)?.oneOf
  if (!Array.isArray(branches)) return []
  return branches
    .map((branch) => resolveNode(root, asSchema(branch) ?? {}))
    .filter((branch): branch is JsonSchema => branch !== null)
}

/** Required pointers for the whole document, following the active branch. */
export function requiredPointers(root: JsonSchema, values: Record<string, unknown>): Set<string> {
  const required = new Set<string>()
  const collect = (node: JsonSchema, parts: string[], ancestors = new Set<JsonSchema>()) => {
    const resolved = resolveNode(root, node)
    if (!resolved || ancestors.has(resolved) || ancestors.size >= 64) return
    const visited = new Set(ancestors).add(resolved)
    if (Array.isArray(resolved.required)) {
      for (const name of resolved.required) {
        if (typeof name === "string") required.add(pointerOf([...parts, name]))
      }
    }
    const properties = asSchema(resolved.properties)
    if (!properties) return
    for (const [name, child] of Object.entries(properties)) {
      const childSchema = asSchema(child)
      if (childSchema) collect(childSchema, [...parts, name], visited)
    }
  }
  collect(root, [])
  const switch_ = discriminatorOf(root, root)
  if (switch_) {
    const branch = branchFor(root, root, switch_.key, values[switch_.key])
    if (branch) {
      collect(branch, [])
    } else {
      // 还没选分支时给出各分支的并集：宁可多提示必填，也不要让用户以为都能留空。
      for (const candidate of allBranches(root, root)) collect(candidate, [])
    }
  }
  return required
}

/** Whether a subtree holds `writeOnly` anywhere inside it. */
export function containsSecret(root: JsonSchema, node: JsonSchema): boolean {
  const resolved = resolveNode(root, node)
  if (!resolved) return false
  if (isSecret(resolved)) return true
  const properties = asSchema(resolved.properties)
  if (properties) {
    for (const child of Object.values(properties)) {
      const childSchema = asSchema(child)
      if (childSchema && containsSecret(root, childSchema)) return true
    }
  }
  const items = asSchema(resolved.items)
  return items ? containsSecret(root, items) : false
}

export function readAt(document: Record<string, unknown>, pointer: string): unknown {
  let current: unknown = document
  for (const part of pointerParts(pointer)) {
    if (Array.isArray(current)) {
      current = current[Number(part)]
      continue
    }
    if (!current || typeof current !== "object") return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

/** The form's support verdict for a whole declaration. */
export function formSupport(schema: JsonSchema | null): string | null {
  if (!schema) return "插件没有返回配置声明"
  const types = nodeTypes(schema)
  if (!types.includes("object")) return "配置声明的根节点必须是对象"
  return unsupportedReason(schema, schema)
}

export function configIsEditable(state: SessionPluginConfigState): boolean {
  return state.state !== "not_required" && state.state !== "error" && !formSupport(state.schema)
}
