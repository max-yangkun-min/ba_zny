import type { SessionPluginConfigState } from "@blade-hq/agent-client/internal"

export type JsonSchema = Record<string, unknown>

function asSchema(value: unknown): JsonSchema | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonSchema) : null
}

export function pointerOf(parts: (string | number)[]): string {
  if (!parts.length) return "/"
  return parts.map((part) => `/${String(part).replace(/~/g, "~0").replace(/\//g, "~1")}`).join("")
}

export function pointerParts(pointer: string): string[] {
  return pointer === ""
    ? []
    : pointer
        .slice(1)
        .split("/")
        .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"))
}

function resolveNode(root: JsonSchema, node: JsonSchema): JsonSchema | null {
  let current = node
  for (let depth = 0; depth < 16; depth++) {
    if (typeof current.$ref !== "string") return current
    if (!current.$ref.startsWith("#/")) return null
    let target: unknown = root
    for (const part of pointerParts(current.$ref.slice(1))) {
      if (!target || typeof target !== "object" || !Object.hasOwn(target, part)) return null
      target = (target as JsonSchema)[part]
    }
    const resolved = asSchema(target)
    if (!resolved) return null
    const { $ref: _, ...siblings } = current
    if (
      Object.entries(siblings).some(
        ([key, value]) =>
          key in resolved && JSON.stringify(resolved[key]) !== JSON.stringify(value),
      )
    )
      return null
    current = Object.keys(siblings).length ? { ...resolved, ...siblings } : resolved
  }
  return null
}

function nodeTypes(node: JsonSchema): string[] {
  if (typeof node.type === "string") return [node.type]
  if (Array.isArray(node.type))
    return node.type.filter((item): item is string => typeof item === "string")
  if (node.properties) return ["object"]
  if (node.items) return ["array"]
  return []
}

const UNSUPPORTED_KEYWORDS = [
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

/** Validation and presentation are separate: refuse unsupported UI instead of dropping fields. */
function unsupportedReason(
  root: JsonSchema,
  node: JsonSchema,
  path: string[] = [],
  ancestors = new Set<JsonSchema>(),
): string | null {
  const pointer = pointerOf(path)
  const resolved = resolveNode(root, node)
  if (!resolved) return `${pointer} 使用了表单无法解析的引用`
  if (ancestors.has(resolved) || ancestors.size >= 64)
    return `${pointer} 使用了递归或过深声明，无法呈现有限表单`
  const visited = new Set(ancestors).add(resolved)
  for (const keyword of UNSUPPORTED_KEYWORDS) {
    if (keyword in resolved) return `${pointer} 使用了平台暂不支持在表单里呈现的写法：${keyword}`
  }
  if (asSchema(resolved.additionalProperties))
    return `${pointer} 使用了 additionalProperties 声明，表单无法确定字段集合`
  const types = nodeTypes(resolved).filter((type) => type !== "null")
  if (types.length > 1) return `${pointer} 使用了表单暂不支持的类型组合，请使用 oneOf 表达可选类型`
  if (resolved.writeOnly === true && types.length && !types.includes("string"))
    return `${pointer} 的秘密字段暂只支持文本类型`
  for (const [name, child] of Object.entries(asSchema(resolved.properties) ?? {})) {
    const childSchema = asSchema(child)
    if (!childSchema) return `${pointerOf([...path, name])} 使用了表单暂不支持的布尔声明`
    const reason = unsupportedReason(root, childSchema, [...path, name], visited)
    if (reason) return reason
  }
  for (const keyword of ["oneOf", "anyOf", "allOf"] as const) {
    if (!Array.isArray(resolved[keyword])) continue
    for (const [index, branch] of resolved[keyword].entries()) {
      const branchSchema = asSchema(branch)
      if (!branchSchema) return `${pointer}/${keyword}/${index} 使用了表单暂不支持的布尔声明`
      const reason = unsupportedReason(root, branchSchema, path, visited)
      if (reason) return reason
    }
  }
  const items = asSchema(resolved.items)
  if (types.includes("array") && !items) return `${pointer}/items 缺少可呈现的项目声明`
  return items ? unsupportedReason(root, items, [...path, "[]"], visited) : null
}

export function formSupport(schema: JsonSchema | null): string | null {
  if (!schema) return "插件没有返回配置声明"
  if (!nodeTypes(schema).includes("object")) return "配置声明的根节点必须是对象"
  return unsupportedReason(schema, schema)
}

export function configIsEditable(state: SessionPluginConfigState): boolean {
  return state.state !== "not_required" && state.state !== "error" && !formSupport(state.schema)
}
