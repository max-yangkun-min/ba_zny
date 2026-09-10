import type {
  SessionPluginConfigError,
  SessionPluginConfigSet,
  SessionPluginConfigState,
} from "@blade-hq/agent-client"
import { useMemo, useState } from "react"
import {
  type JsonSchema,
  containsSecret,
  discriminatorOf,
  formSupport,
  hintOf,
  labelOf,
  nodeTypes,
  optionsOf,
  pointerOf,
  pointerParts,
  requiredPointers,
  resolveNode,
} from "./plugin-config-schema"

export interface SessionPluginConfigDraft {
  set: SessionPluginConfigSet[]
  remove: string[]
}

export interface SessionPluginConfigFormProps {
  config: SessionPluginConfigState
  submitting: boolean
  errors: SessionPluginConfigError[]
  failure: string | null
  onSubmit: (draft: SessionPluginConfigDraft) => void
  onCancel: () => void
}

type Values = Record<string, unknown>

const INPUT_CLASS =
  "box-border min-w-0 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1 text-xs"

function splitPointer(pointer: string): string[] {
  return pointerParts(pointer)
}

function assignAt(target: Values, pointer: string, value: unknown, root: JsonSchema) {
  const parts = splitPointer(pointer)
  let current: unknown = target
  let node = root
  for (const part of parts.slice(0, -1)) {
    if (!current || typeof current !== "object") return
    const resolved = resolveNode(root, node) ?? {}
    node = (Array.isArray(current) ? resolved.items : (resolved.properties as Values | undefined)?.[part]) as JsonSchema ?? {}
    const container = current as Values
    if (!Object.hasOwn(container, part) || container[part] === null || typeof container[part] !== "object") {
      const child = resolveNode(root, node) ?? {}
      Object.defineProperty(container, part, { value: nodeTypes(child).includes("array") ? [] : {}, enumerable: true, configurable: true, writable: true })
    }
    current = container[part]
  }
  const last = parts[parts.length - 1]
  if (Array.isArray(current)) {
    current[Number(last)] = value
  } else if (current && typeof current === "object") {
    Object.defineProperty(current, last, { value, enumerable: true, configurable: true, writable: true })
  }
}

function emptyValueFor(root: JsonSchema, node: JsonSchema): unknown {
  const resolved = resolveNode(root, node) ?? {}
  if (resolved.default !== undefined) return structuredClone(resolved.default)
  const enumOptions = optionsOf(resolved)
  if (enumOptions?.length) return enumOptions[0].value
  const types = nodeTypes(resolved)
  if (types.includes("boolean")) return false
  if (types.length === 1 && types[0] === "null") return null
  if (types.includes("integer") || types.includes("number")) return 0
  if (types.includes("array")) return []
  if (types.includes("object")) {
    const result: Values = {}
    for (const [name, child] of Object.entries((resolved.properties ?? {}) as Record<string, JsonSchema>)) {
      result[name] = emptyValueFor(root, child)
    }
    return result
  }
  return ""
}

/** Emit every rendered leaf, so fields the form does not render keep their value. */
function collectLeaves(
  root: JsonSchema,
  node: JsonSchema,
  value: unknown,
  parts: string[],
  out: SessionPluginConfigSet[],
) {
  const resolved = resolveNode(root, node) ?? {}
  if (resolved.writeOnly === true) {
    // 秘密只在用户重新输入时提交，这里永不回传。
    return
  }
  if (Array.isArray(value)) {
    const itemSchema = (resolved.items ?? null) as JsonSchema | null
    if (itemSchema && containsSecret(root, itemSchema)) {
      value.forEach((item, index) =>
        collectLeaves(root, itemSchema, item, [...parts, String(index)], out),
      )
      return
    }
    out.push({ path: pointerOf(parts), value })
    return
  }
  if (value !== null && typeof value === "object") {
    const properties = (resolved.properties ?? {}) as Record<string, JsonSchema>
    for (const [name, child] of Object.entries(properties)) {
      collectLeaves(root, child, (value as Values)[name], [...parts, name], out)
    }
    return
  }
  if (value === undefined) {
    if (nodeTypes(resolved).includes("boolean")) out.push({ path: pointerOf(parts), value: false })
    return
  }
  out.push({ path: pointerOf(parts), value })
}

export function SessionPluginConfigForm({
  config,
  submitting,
  errors,
  failure,
  onSubmit,
  onCancel,
}: SessionPluginConfigFormProps) {
  const schema = config.schema
  const [values, setValues] = useState<Values>(() => {
    const draft = structuredClone(config.values) as Values
    // 分支选择器需要一开始就有值：否则界面显示不出当前分支，必填提示与
    // 保存内容也会自相矛盾。默认值只是呈现，用户不点保存就仍然是未配置。
    const switcher = config.schema ? discriminatorOf(config.schema, config.schema) : null
    if (switcher && draft[switcher.key] === undefined) {
      const declared = (resolveNode(config.schema as JsonSchema, config.schema as JsonSchema)?.properties ??
        {}) as Record<string, JsonSchema>
      const fallback = (declared[switcher.key] as JsonSchema | undefined)?.default
      if (fallback !== undefined) draft[switcher.key] = fallback
    }
    return draft
  })
  const [secrets, setSecrets] = useState<Record<string, string>>({})
  const [cleared, setCleared] = useState<string[]>([])

  const filled = useMemo(() => new Set(config.write_only), [config.write_only])
  const required = useMemo(
    () => (schema ? requiredPointers(schema, values) : new Set<string>()),
    [schema, values],
  )
  const errorAt = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of errors) map.set(item.path, item.message)
    return map
  }, [errors])

  const support = useMemo(() => formSupport(schema), [schema])
  if (!schema || support) {
    return (
      <div className="space-y-3 text-xs">
        <p className="text-[hsl(var(--muted-foreground))]">{support}</p>
        <div className="flex justify-end">
          <button type="button" className="rounded-full border border-[hsl(var(--border))] px-2.5 py-1" onClick={onCancel}>
            关闭
          </button>
        </div>
      </div>
    )
  }

  const change = (pointer: string, value: unknown) => {
    setValues((current) => {
      const next = structuredClone(current)
      assignAt(next, pointer, value, schema)
      return next
    })
    setCleared((current) => current.filter((item) => item !== pointer))
  }

  const submit = () => {
    const set: SessionPluginConfigSet[] = []
    collectLeaves(schema, schema, values, [], set)
    for (const [path, value] of Object.entries(secrets)) {
      if (value.length) set.push({ path, value })
    }
    onSubmit({ set, remove: cleared })
  }

  const branch = discriminatorOf(schema, schema)
  const properties = (resolveNode(schema, schema)?.properties ?? {}) as Record<string, JsonSchema>

  return (
    <div className="space-y-3 text-xs">
      {failure ? (
        <p className="rounded-md border border-[hsl(var(--destructive))] px-2 py-1 text-[hsl(var(--destructive))]">
          {failure}
        </p>
      ) : null}
      {branch ? (
        <fieldset className="space-y-1">
          <legend className="font-medium">{branch.label}</legend>
          <div className="flex flex-wrap gap-3">
            {branch.options.map((option) => (
              <label key={option.value} className="flex items-center gap-1">
                <input
                  type="radio"
                  name={pointerOf([branch.key])}
                  checked={String(values[branch.key] ?? "") === option.value}
                  onChange={() => change(pointerOf([branch.key]), option.value)}
                />
                <span>{option.label}</span>
              </label>
            ))}
          </div>
          {errorAt.get(pointerOf([branch.key])) ? (
            <p className="text-[hsl(var(--destructive))]">{errorAt.get(pointerOf([branch.key]))}</p>
          ) : null}
        </fieldset>
      ) : null}
      {Object.entries(properties)
        .filter(([name]) => name !== branch?.key)
        .map(([name, child]) => (
          <Field
            key={name}
            root={schema}
            node={child}
            pointer={pointerOf([name])}
            name={name}
            value={values[name]}
            requiredPointers={required}
            filled={filled}
            secrets={secrets}
            cleared={cleared}
            errorAt={errorAt}
            onChange={change}
            onSecret={(path, value) => {
              setCleared((current) => current.filter((item) => item !== path))
              setSecrets((current) => ({ ...current, [path]: value }))
            }}
            onClear={(path) => {
              setSecrets((current) => {
                const next = { ...current }
                delete next[path]
                return next
              })
              setCleared((current) => (current.includes(path) ? current : [...current, path]))
            }}
          />
        ))}
      <div className="flex items-center justify-end gap-2 pt-1">
        <button type="button" className="rounded-full border border-[hsl(var(--border))] px-2.5 py-1" onClick={onCancel}>
          取消
        </button>
        <button
          type="button"
          disabled={submitting}
          className="rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--primary))] px-2.5 py-1 text-[hsl(var(--primary-foreground))]"
          onClick={submit}
        >
          {submitting ? "保存中…" : "保存"}
        </button>
      </div>
    </div>
  )
}

interface FieldProps {
  root: JsonSchema
  node: JsonSchema
  pointer: string
  name: string
  value: unknown
  requiredPointers: Set<string>
  filled: Set<string>
  secrets: Record<string, string>
  cleared: string[]
  errorAt: Map<string, string>
  onChange: (pointer: string, value: unknown) => void
  onSecret: (path: string, value: string) => void
  onClear: (path: string) => void
}

function Field(props: FieldProps) {
  const { root, node, pointer, name, value, errorAt, requiredPointers } = props
  const resolved = resolveNode(root, node) ?? {}
  const hint = hintOf(resolved)
  const error = errorAt.get(pointer)
  const types = nodeTypes(resolved)
  const required = requiredPointers.has(pointer)
  const singleControl =
    resolved.writeOnly === true ||
    types.includes("boolean") ||
    (!types.includes("object") &&
      !types.includes("array") &&
      !(types.length === 1 && types[0] === "null"))
  const labelText = labelOf(resolved, name)
  const secretState =
    resolved.writeOnly === true
      ? props.secrets[pointer]
        ? "待保存"
        : props.filled.has(pointer) && !props.cleared.includes(pointer)
          ? "已保存，留空保持不变"
          : null
      : null

  return (
    <div className="space-y-1">
      <div className="flex items-baseline gap-1">
        {singleControl ? (
          <label htmlFor={pointer} className="font-medium">
            {labelText}
          </label>
        ) : (
          <span className="font-medium">{labelText}</span>
        )}
        {required ? <span className="text-[hsl(var(--destructive))]">* 必填</span> : null}
      </div>
      <FieldInput {...props} node={resolved} value={value} types={types} />
      {hint ? <p className="text-[hsl(var(--muted-foreground))]">{hint}</p> : null}
      {secretState ? <p className="text-[hsl(var(--muted-foreground))]">{secretState}</p> : null}
      {error ? <p className="text-[hsl(var(--destructive))]">{error}</p> : null}
    </div>
  )
}

function FieldInput(props: FieldProps & { types: string[] }) {
  const { root, node, pointer, name, value, requiredPointers, types } = props
  const required = requiredPointers.has(pointer)

  if (node.writeOnly === true) {
    return (
      <div className="space-y-1">
        <input
          id={pointer}
          aria-required={required}
          type="password"
          autoComplete="new-password"
          className={INPUT_CLASS}
          value={props.secrets[pointer] ?? ""}
          placeholder={props.filled.has(pointer) && !props.cleared.includes(pointer) ? "已填写，留空保持不变" : "尚未填写"}
          onChange={(event) => props.onSecret(pointer, event.target.value)}
        />
        {props.filled.has(pointer) || props.secrets[pointer] ? (
          <button
            type="button"
            className="mt-1 block text-left underline text-[hsl(var(--muted-foreground))]"
            onClick={() => props.onClear(pointer)}
          >
            清除已保存的值
          </button>
        ) : null}
      </div>
    )
  }

  const enumOptions = optionsOf(node)
  if (enumOptions && !types.includes("object") && !types.includes("array")) {
    const raw = value === undefined || value === null ? "" : String(value)
    return (
      <select
        id={pointer}
        aria-required={required}
        className={INPUT_CLASS}
        value={raw}
        onChange={(event) => props.onChange(pointer, optionValue(enumOptions, event.target.value))}
      >
        <option value="">{required ? "请选择" : "（未设置）"}</option>
        {enumOptions.map((option) => (
          <option key={String(option.value)} value={String(option.value)}>
            {option.label}
          </option>
        ))}
      </select>
    )
  }

  if (types.includes("boolean")) {
    return (
      <label className="flex items-center gap-2">
        <input
          id={pointer}
          aria-required={required}
          type="checkbox"
          checked={value === true}
          onChange={(event) => props.onChange(pointer, event.target.checked)}
        />
        <span className="text-[hsl(var(--muted-foreground))]">{value === true ? "已开启" : "已关闭"}</span>
      </label>
    )
  }

  if (types.includes("array")) {
    const items = (node.items ?? {}) as JsonSchema
    const itemHasSecret = containsSecret(root, items)
    const list = Array.isArray(value) ? value : []
    return (
      <div className="space-y-2">
        {list.map((item, index) => (
          <div key={index} className="space-y-1 rounded-md border border-[hsl(var(--border))] p-2">
            <Field
              {...props}
              node={items}
              pointer={pointerOf([...splitPointer(pointer), String(index)])}
              name={`${labelOf(node, name)} ${index + 1}`}
              value={item}
            />
            {!itemHasSecret ? <button
                type="button"
                className="underline"
                onClick={() => props.onChange(pointer, list.filter((_, at) => at !== index))}
              >
                删除
            </button> : null}
          </div>
        ))}
        {itemHasSecret ? <p className="text-[hsl(var(--muted-foreground))]">含秘密字段的列表暂不支持删除单项</p> : null}
        <button
          type="button"
          className="rounded-full border border-[hsl(var(--border))] px-2.5 py-1"
          onClick={() => {
            if (itemHasSecret) {
              // 含密钥的列表按项提交：整体替换会静默丢掉没回显的秘密。
              props.onChange(pointerOf([...splitPointer(pointer), String(list.length)]), emptyValueFor(root, items))
              return
            }
            props.onChange(pointer, [...list, emptyValueFor(root, items)])
          }}
        >
          添加一项
        </button>
      </div>
    )
  }

  if (types.includes("object")) {
    const properties = (node.properties ?? {}) as Record<string, JsonSchema>
    const nested = discriminatorOf(root, node)
    return (
      <div className="space-y-2 rounded-md border border-[hsl(var(--border))] p-2">
        {nested ? (
          <div className="flex flex-wrap gap-3">
            {nested.options.map((option) => (
              <label key={option.value} className="flex items-center gap-1">
                <input
                  type="radio"
                  name={pointerOf([...splitPointer(pointer), nested.key])}
                  checked={String((value as Values | undefined)?.[nested.key] ?? "") === option.value}
                  onChange={() => props.onChange(pointerOf([...splitPointer(pointer), nested.key]), option.value)}
                />
                <span>{option.label}</span>
              </label>
            ))}
          </div>
        ) : null}
        {Object.entries(properties)
          .filter(([childName]) => childName !== nested?.key)
          .map(([childName, child]) => (
            <Field
              key={childName}
              {...props}
              node={child}
              pointer={pointerOf([...splitPointer(pointer), childName])}
              name={childName}
              value={(value as Values | undefined)?.[childName]}
            />
          ))}
      </div>
    )
  }

  if (types.length === 1 && types[0] === "null") {
    return <label className="flex items-center gap-2"><input type="checkbox" checked={value === null} onChange={(event) => props.onChange(pointer, event.target.checked ? null : undefined)} />置为空值</label>
  }

  const numeric = types.includes("number") || types.includes("integer")
  const nullable = types.includes("null")
  const isNull = value === null
  return (
    <div className="space-y-1">
      <input
        id={pointer}
        aria-required={required}
        type={numeric ? "number" : "text"}
        className={INPUT_CLASS}
        value={isNull ? "" : String(value ?? "")}
        placeholder={placeholderFor(node, nullable)}
        disabled={isNull}
        onChange={(event) => {
          const raw = event.target.value
          if (!raw && nullable) {
            props.onChange(pointer, null)
            return
          }
          props.onChange(pointer, numeric ? Number(raw) : raw)
        }}
      />
      {nullable ? (
        <label className="flex items-center gap-2 text-[hsl(var(--muted-foreground))]">
          <input type="checkbox" checked={isNull} onChange={(event) => props.onChange(pointer, event.target.checked ? null : "")} />
          <span>置为空值</span>
        </label>
      ) : null}
    </div>
  )
}

function placeholderFor(node: JsonSchema, nullable: boolean): string {
  if (node.default !== undefined) return `默认 ${String(node.default)}（不会自动保存）`
  return nullable ? "留空表示空值" : ""
}

function optionValue(options: { value: unknown }[], raw: string): unknown {
  if (raw === "") return ""
  const found = options.find((option) => String(option.value) === raw)
  return found ? found.value : raw
}
