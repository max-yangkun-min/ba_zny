import type {
  SessionPluginConfigError,
  SessionPluginConfigSet,
  SessionPluginConfigState,
} from "@blade-hq/agent-client/internal"
import { Validator as JsonSchemaValidator, type Schema } from "@cfworker/json-schema"
import Form from "@rjsf/core/lib/components/Form.js"
import getDefaultRegistry from "@rjsf/core/lib/getDefaultRegistry.js"
import type {
  ArrayFieldItemTemplateProps,
  FieldProps,
  FieldTemplateProps,
  MultiSchemaFieldTemplateProps,
  RJSFSchema,
  ValidatorType,
} from "@rjsf/utils"
import {
  createSchemaUtils,
  ROOT_SCHEMA_PREFIX,
  TranslatableString,
  withIdRefPrefix,
} from "@rjsf/utils"
import { Plus, Trash2 } from "lucide-react"
import { isValidElement, useMemo, useState } from "react"
import {
  type ConfigValues,
  configDraftOperations,
  createConfigDraft,
  originalConfigPath,
} from "./plugin-config-draft"
import { formSupport, pointerOf } from "./plugin-config-schema"

export interface SessionPluginConfigDraft {
  set: SessionPluginConfigSet[]
  remove: string[]
}
export interface SessionPluginConfigFormProps {
  collapseHelp?: boolean
  config: SessionPluginConfigState
  submitting: boolean
  errors: SessionPluginConfigError[]
  failure: string | null
  onSubmit: (draft: SessionPluginConfigDraft) => void
  onCancel: () => void
  submitLabel?: string
  submittingLabel?: string
}

interface ConfigFormContext {
  collapseHelp?: boolean
  initial: ConfigValues
  values: ConfigValues
  changeRoot: (values: ConfigValues) => void
  retained: Map<string, string>
  removed: Set<string>
  errors: SessionPluginConfigError[]
}
const defaults = getDefaultRegistry<unknown, RJSFSchema, ConfigFormContext>()
// RJSF needs validation to select branches. Interpret schemas so extension CSP never needs eval.
// Form submission deliberately uses server validation: required secrets are redacted in formData.
const validator: ValidatorType<unknown, RJSFSchema, ConfigFormContext> = {
  isValid(schema, data, rootSchema) {
    try {
      const candidate = new JsonSchemaValidator(withIdRefPrefix(schema) as Schema, "2020-12")
      candidate.addSchema(structuredClone(rootSchema) as Schema, ROOT_SCHEMA_PREFIX)
      return candidate.validate(data === undefined ? undefined : JSON.parse(JSON.stringify(data))).valid
    } catch {
      return false
    }
  },
  validateFormData() {
    throw new Error("插件配置必须由服务端校验")
  },
  rawValidation() {
    throw new Error("插件配置必须由服务端校验")
  },
}

function presentationSchema(schema: RJSFSchema): RJSFSchema {
  const { default: _default, ...withoutDefault } = schema
  let result = withoutDefault
  if (result.properties)
    result.properties = Object.fromEntries(
      Object.entries(result.properties).map(([key, child]) => [
        key,
        typeof child === "boolean" ? child : presentationSchema(child),
      ]),
    )
  if (result.items && !Array.isArray(result.items) && typeof result.items !== "boolean")
    result.items = presentationSchema(result.items)
  if (result.allOf) {
    result.allOf = result.allOf.map((branch) =>
      typeof branch === "boolean" ? branch : presentationSchema(branch),
    )
    result = createSchemaUtils(validator, result).retrieveSchema(result)
  }
  for (const keyword of ["oneOf", "anyOf"] as const) {
    const branches = result[keyword]
    if (!branches) continue
    result[keyword] = branches.map((branch) =>
      typeof branch === "boolean" ? branch : presentationSchema(branch),
    )
    if (result.properties) {
      const common = { type: "object" as const, properties: result.properties }
      const utils = createSchemaUtils(validator, result)
      result[keyword] = result[keyword]!.map((branch) =>
        typeof branch === "boolean"
          ? branch
          : utils.retrieveSchema({ title: branch.title, allOf: [common, branch] }),
      )
      const { properties: _properties, ...withoutProperties } = result
      result = withoutProperties
    }
  }
  return result
}

function ConfigMultiSchemaField(props: MultiSchemaFieldTemplateProps<unknown, RJSFSchema, ConfigFormContext>) {
  return (
    <div className="rjsf-field">
      <label htmlFor={isValidElement<{ id?: string }>(props.selector) ? props.selector.props.id : undefined}>
        配置方式
      </label>
      {props.selector}
      {props.optionSchemaField}
    </div>
  )
}

function ConfigSchemaField(inputProps: FieldProps<unknown, RJSFSchema, ConfigFormContext>) {
  const path =
    inputProps.name === "" && inputProps.onKeyRename
      ? [...inputProps.fieldPathId.path, ""]
      : inputProps.fieldPathId.path
  const props = {
    ...inputProps,
    fieldPathId: {
      ...inputProps.fieldPathId,
      path,
      $id: `plugin-config-${path.map((part) => `${String(part).length}:${part}`).join("-")}`,
    },
    onChange: ((value, changedPath, ...rest) => {
      if (changedPath.length === 1 && changedPath[0] === "")
        inputProps.registry.formContext.changeRoot({
          ...inputProps.registry.formContext.values,
          "": value,
        })
      else inputProps.onChange(value, changedPath, ...rest)
    }) as typeof inputProps.onChange,
  }
  const { schema, registry, fieldPathId, formData, onChange, disabled, readonly } = props
  const context = registry.formContext
  const pointer = pointerOf(originalConfigPath(fieldPathId.path, context.removed))
  const originalMarker = [...context.retained].find(([, path]) => path === pointer)?.[0]
  if (schema.const !== undefined && schema.writeOnly !== true)
    return (
      <>
        {context.errors
          .filter((error) => error.path === pointer)
          .map((error) => (
            <p role="alert" key={error.message}>
              {error.message}
            </p>
          ))}
      </>
    )
  if (schema.writeOnly === true) {
    const kept = typeof formData === "string" && context.retained.has(formData)
    return (
      <div className="rjsf-field">
        {Array.isArray(schema.type) && schema.type.includes("null") ? (
          <label>
            <input
              type="checkbox"
              checked={formData === null}
              disabled={disabled || readonly}
              onChange={(event) =>
                onChange(event.target.checked ? null : undefined, fieldPathId.path)
              }
            />
            {schema.title ?? props.name}：置为空值
          </label>
        ) : null}
        <label htmlFor={fieldPathId.$id} data-required={props.required}>
          {schema.title ?? props.name}
        </label>
        <input
          id={fieldPathId.$id}
          type="password"
          autoComplete="new-password"
          aria-required={props.required ?? false}
          disabled={disabled || readonly || formData === null}
          value={kept ? "" : String(formData ?? "")}
          placeholder={kept ? "已填写，留空保持不变" : "尚未填写"}
          onChange={(event) => onChange(event.target.value || originalMarker, fieldPathId.path)}
        />
        {kept ? <p>已保存，留空保持不变</p> : null}
        {formData !== undefined ? (
          <button
            type="button"
            disabled={disabled || readonly}
            onClick={() => onChange(undefined, fieldPathId.path)}
          >
            清除已保存的值
          </button>
        ) : null}
        {schema.description ? context.collapseHelp ? <details><summary>如何获取</summary><p>{schema.description}</p></details> : <p>{schema.description}</p> : null}
        {context.errors
          .filter((error) => error.path === pointer)
          .map((error) => (
            <p role="alert" key={error.message}>
              {error.message}
            </p>
          ))}
      </div>
    )
  }
  const types = Array.isArray(schema.type) ? schema.type : [schema.type]
  if (types.includes("null")) {
    const nonNull = types.filter((type) => type !== "null")
    const inner = { ...schema, type: nonNull[0] } as RJSFSchema
    return (
      <div className="rjsf-field">
        <label>
          <input
            type="checkbox"
            checked={formData === null}
            disabled={disabled || readonly}
            onChange={(event) =>
              onChange(
                event.target.checked
                  ? null
                  : nonNull[0] === "object"
                    ? {}
                    : nonNull[0] === "array"
                      ? []
                      : undefined,
                fieldPathId.path,
              )
            }
          />
          {schema.title ?? props.name}：置为空值
        </label>
        {nonNull.length && formData !== null ? (
          <defaults.fields.SchemaField {...props} schema={inner} />
        ) : null}
      </div>
    )
  }
  return <defaults.fields.SchemaField {...props} />
}

function ConfigFieldTemplate(props: FieldTemplateProps<unknown, RJSFSchema, ConfigFormContext>) {
  const pointer = pointerOf(
    originalConfigPath(props.fieldPathId.path, props.registry.formContext.removed),
  )
  return (
    <div className={props.classNames} hidden={props.hidden}>
      {props.displayLabel ? (
        <label htmlFor={props.id} data-required={props.required}>
          {props.label}
        </label>
      ) : null}
      {props.displayLabel && props.description ? props.registry.formContext.collapseHelp ? <details><summary>如何获取</summary>{props.description}</details> : props.description : null}
      {props.children}
      {props.help}
      {props.registry.formContext.errors
        .filter((error) => error.path === pointer)
        .map((error) => (
          <p role="alert" key={error.message}>
            {error.message}
          </p>
        ))}
    </div>
  )
}

function ConfigArrayItem(
  props: ArrayFieldItemTemplateProps<unknown, RJSFSchema, ConfigFormContext>,
) {
  const { buttonsProps: buttons, registry } = props
  return (
    <div className="rjsf-array-item">
      {props.children}
      {buttons.hasRemove ? (
        <button
          type="button"
          title="删除"
          aria-label="删除"
          disabled={buttons.disabled || buttons.readonly}
          onClick={(event) => {
            const path = originalConfigPath(buttons.fieldPathId.path, registry.formContext.removed)
            let previous: unknown = registry.formContext.initial
            for (const part of path)
              previous =
                previous && typeof previous === "object"
                  ? (previous as ConfigValues)[part]
                  : undefined
            if (previous !== undefined) registry.formContext.removed.add(pointerOf(path))
            buttons.onRemoveItem(event)
          }}
        >
          <Trash2 size={14} />
        </button>
      ) : null}
    </div>
  )
}

export function SessionPluginConfigForm({
  config,
  submitting,
  errors,
  failure,
  onSubmit,
  onCancel,
  submitLabel = "保存",
  submittingLabel = "保存中…",
  collapseHelp = false,
}: SessionPluginConfigFormProps) {
  const [initial] = useState(() => createConfigDraft(config))
  const [values, setValues] = useState(initial.values)
  const [removed] = useState(() => new Set<string>())
  const [draftFailure, setDraftFailure] = useState<string | null>(null)
  const support = useMemo(() => formSupport(config.schema), [config.schema])
  const schema = useMemo(() => {
    try {
      return config.schema ? presentationSchema(config.schema as RJSFSchema) : null
    } catch {
      return null
    }
  }, [config.schema])
  const context = {
    collapseHelp,
    retained: initial.retained,
    removed,
    errors,
    initial: initial.values,
    values,
    changeRoot: setValues,
  }
  if (!schema || support)
    return (
      <div className="space-y-3 text-xs">
        <p>{support ?? "配置声明的组合无法呈现，请联系插件提供方"}</p>
        <button type="button" onClick={onCancel}>
          关闭
        </button>
      </div>
    )
  return (
    <div className="blade-plugin-config text-xs">
      <style>{`
      .blade-plugin-config .rjsf-field, .blade-plugin-config fieldset { min-width:0; margin:0 0 10px; padding:0; border:0 }
      .blade-plugin-config label, .blade-plugin-config legend { display:block; font-size:12px; font-weight:500; overflow-wrap:anywhere; margin-bottom:4px }
      .blade-plugin-config label[data-required=true]::after { content:' *'; color:hsl(var(--destructive)) }
      .blade-plugin-config input:not([type=checkbox]):not([type=radio]), .blade-plugin-config select { box-sizing:border-box; width:100%; min-width:0; padding:6px 8px; border:1px solid hsl(var(--border)); border-radius:6px; background:hsl(var(--background)); color:inherit }
      .blade-plugin-config input[type=checkbox] { margin-right:6px }
      .blade-plugin-config p { overflow-wrap:anywhere; margin:4px 0; color:hsl(var(--muted-foreground)) }
      .blade-plugin-config [role=alert] { color:hsl(var(--destructive)) }
      .blade-plugin-config .rjsf-array-item { border-left:2px solid hsl(var(--border)); padding-left:10px; margin-bottom:10px }
      .blade-plugin-config button { padding:5px 8px; border:1px solid hsl(var(--border)); border-radius:6px }
      .blade-plugin-config button:disabled { opacity:.5 }
      .blade-plugin-config .control-label { display:block }
    `}</style>
      {failure || draftFailure ? <p role="alert">{failure ?? draftFailure}</p> : null}
      <Form<unknown, RJSFSchema, ConfigFormContext>
        schema={schema!}
        validator={validator}
        formData={values}
        formContext={context}
        fields={{ SchemaField: ConfigSchemaField }}
        templates={{
          FieldTemplate: ConfigFieldTemplate,
          ArrayFieldItemTemplate: ConfigArrayItem,
          MultiSchemaFieldTemplate: ConfigMultiSchemaField,
          ButtonTemplates: {
            ...defaults.templates.ButtonTemplates,
            AddButton: (props) => (
              <button
                type="button"
                title="添加一项"
                aria-label="添加一项"
                disabled={props.disabled}
                onClick={props.onClick}
              >
                <Plus size={14} />
              </button>
            ),
          },
        }}
        uiSchema={{
          "ui:globalOptions": { orderable: false, copyable: false, addable: true },
          "ui:submitButtonOptions": { norender: true },
        }}
        experimental_defaultFormStateBehavior={{
          emptyObjectFields: "populateAllDefaults",
          arrayMinItems: { populate: "never" },
          constAsDefaults: "always",
          allOf: "populateDefaults",
        }}
        disabled={submitting}
        noHtml5Validate
        noValidate
        showErrorList={false}
        translateString={(key, params = []) => {
          if (
            key === TranslatableString.OptionPrefix ||
            key === TranslatableString.TitleOptionPrefix
          )
            return `方式 ${params.at(-1)}`
          if (key === TranslatableString.ArrayItemTitle) return "项目"
          if (key === TranslatableString.EmptyArray) return "暂无项目"
          return defaults.translateString(key, params)
        }}
        onChange={(event) => setValues((event.formData ?? {}) as ConfigValues)}
        onSubmit={(event) => {
          try {
            onSubmit(
              configDraftOperations(
                initial.values,
                (event.formData ?? {}) as ConfigValues,
                initial.retained,
                removed,
              ),
            )
          } catch (error) {
            setDraftFailure((error as Error).message)
          }
        }}
      >
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onCancel}>
            取消
          </button>
          <button type="submit" disabled={submitting}>
            {submitting ? submittingLabel : submitLabel}
          </button>
        </div>
      </Form>
    </div>
  )
}
