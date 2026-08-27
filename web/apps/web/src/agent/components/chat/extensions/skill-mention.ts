import Mention from "@tiptap/extension-mention"
import { PluginKey } from "@tiptap/pm/state"

export interface SkillMentionAttrs {
  skillId: string
  displayName: string
  description: string
  /** 本地已有 = 直接可用；Hub 技能还要先加载，未安装的还要先装。 */
  local: boolean
  installed: boolean
}

export interface SkillOnlySuggestionItem {
  skillId: string
  displayName?: string
  description: string
  local?: boolean
  installed?: boolean
}

export interface SkillCommandSuggestionItem {
  type: "command"
  id: string
  label: string
  description: string
}

export interface SkillSuggestionSkillItem extends SkillOnlySuggestionItem {
  type: "skill"
}

export interface WorkflowInputSummary {
  name: string
  description?: string | null
  required?: boolean
  /** flow.json 里原样的 JSON 默认值:0 / false / "" 都是合法默认值,不止字符串 */
  default?: unknown
}

/** 已安装的工作流:选中后往输入框填「运行工作流 X」,由主智能体调 workflow:run 前台执行。 */
export interface SkillWorkflowSuggestionItem {
  type: "workflow"
  name: string
  displayName: string
  description: string
  /** 声明的输入参数:插入文本带上「参数名=」模板,用户补值、模型照传 inputs。 */
  inputs?: WorkflowInputSummary[]
}

export type SkillSuggestionItem =
  | SkillSuggestionSkillItem
  | SkillCommandSuggestionItem
  | SkillWorkflowSuggestionItem

/** 工作流胶囊后跟的参数模板文本:用户把「=」后补上值,模型按 key=value 填 inputs。 */
export function workflowParamsTail(item: SkillWorkflowSuggestionItem): string {
  const params = (item.inputs ?? []).filter((p) => p.name)
  if (params.length === 0) return " "
  // 有没有默认值看字段在不在,不看真值:0 / false / "" 都是合法默认值,
  // 按真值判会把它们换成 <说明> 占位,用户直接发出去就覆盖掉了正确的默认值
  const filled = params
    .map((p) => {
      const hasDefault = p.default !== undefined && p.default !== null
      const value = hasDefault
        ? typeof p.default === "string"
          ? p.default
          : JSON.stringify(p.default)
        : `<${p.description || "填值"}>`
      return `${p.name}=${value}`
    })
    .join(" ")
  return ` ${filled} `
}

export function workflowRunText(item: SkillWorkflowSuggestionItem): string {
  return `运行工作流 ${item.name}${workflowParamsTail(item)}`.trimEnd()
}

export const COMMANDS: SkillCommandSuggestionItem[] = [
  {
    type: "command",
    id: "resync",
    label: "同步技能",
    description: "从配置的技能目录拉取最新内容",
  },
]

export const skillMentionSuggestionKey = new PluginKey("skillMentionSuggestion")

function getSkillMentionName(attrs: Partial<SkillMentionAttrs>) {
  return attrs.displayName || attrs.skillId || ""
}

export const SkillMention = Mention.extend({
  name: "skillMention",

  addOptions() {
    const parentOptions = this.parent?.()

    return {
      ...parentOptions,
      HTMLAttributes: {
        ...(parentOptions?.HTMLAttributes ?? {}),
        class: "skill-mention-pill",
      },
      deleteTriggerWithBackspace: true,
      suggestion: {
        ...(parentOptions?.suggestion ?? {}),
        char: "/",
        pluginKey: skillMentionSuggestionKey,
      },
      suggestions: parentOptions?.suggestions ?? [],
      renderText: ({ node }) => getSkillMentionName(node.attrs),
      renderHTML: ({ options, node }) => [
        "span",
        {
          ...(options.HTMLAttributes ?? {}),
          class: "skill-mention-pill",
          "data-skill-id": node.attrs.skillId,
          "data-display-name": node.attrs.displayName,
          "data-description": node.attrs.description,
          "data-local": String(node.attrs.local),
          "data-installed": String(node.attrs.installed),
        },
        getSkillMentionName(node.attrs),
      ],
    }
  },

  addAttributes() {
    return {
      skillId: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-skill-id") || "",
        renderHTML: (attributes: SkillMentionAttrs) => ({
          "data-skill-id": attributes.skillId,
        }),
      },
      displayName: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-display-name") || "",
        renderHTML: (attributes: SkillMentionAttrs) => ({
          "data-display-name": attributes.displayName,
        }),
      },
      description: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-description") || "",
        renderHTML: (attributes: SkillMentionAttrs) => ({
          "data-description": attributes.description,
        }),
      },
      local: {
        default: true,
        parseHTML: (element: HTMLElement) => element.getAttribute("data-local") !== "false",
        renderHTML: (attributes: SkillMentionAttrs) => ({
          "data-local": String(attributes.local),
        }),
      },
      installed: {
        default: true,
        parseHTML: (element: HTMLElement) => element.getAttribute("data-installed") !== "false",
        renderHTML: (attributes: SkillMentionAttrs) => ({
          "data-installed": String(attributes.installed),
        }),
      },
    }
  },
})
