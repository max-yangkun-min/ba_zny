import type { SkillMentionAvailability } from "./chat"

/**
 * 输入框（tiptap）文档的最小结构，以及把它翻译成待发送文本的规则。
 *
 * 首页和会话内是两个不同的输入框组件，但「药丸怎么变成文本」「开头那个技能
 * 是哪个」必须是同一套判定——两边各写一份就会出现只有一侧修好的 bug。
 */
export interface EditorJSON {
  type?: string
  text?: string
  attrs?: Record<string, unknown>
  content?: EditorJSON[]
}

export function serializeEditorContent(node: EditorJSON | null | undefined): string {
  if (!node) return ""

  if (node.type === "text") {
    return node.text ?? ""
  }

  if (node.type === "hardBreak") {
    return "\n"
  }

  if (node.type === "fileMention") {
    const path = typeof node.attrs?.path === "string" ? node.attrs.path : ""
    return path ? `\`${path}\`` : ""
  }

  if (node.type === "skillMention") {
    const skillId = typeof node.attrs?.skillId === "string" ? node.attrs.skillId : ""
    return skillId ? `<skill>${skillId}</skill>` : ""
  }

  if (node.type === "workflowMention") {
    const name = typeof node.attrs?.name === "string" ? node.attrs.name : ""
    return name ? `运行工作流 ${name}` : ""
  }

  const children = (node.content ?? []).map((child) => serializeEditorContent(child))

  if (node.type === "doc") {
    return children.join("\n")
  }

  return children.join("")
}

export interface LeadingSkillMention extends SkillMentionAvailability {
  skillId: string
}

function scanLeadingSkillMention(
  node: EditorJSON | null | undefined,
  seenContent: boolean,
): { skill: LeadingSkillMention | null; seenContent: boolean } {
  if (!node) {
    return { skill: null, seenContent }
  }

  if (node.type === "text") {
    return { skill: null, seenContent: seenContent || /\S/.test(node.text ?? "") }
  }

  if (node.type === "hardBreak" || node.type === "fileMention" || node.type === "workflowMention") {
    return { skill: null, seenContent: true }
  }

  if (node.type === "skillMention") {
    const skillId = typeof node.attrs?.skillId === "string" ? node.attrs.skillId : null
    return {
      skill:
        seenContent || !skillId
          ? null
          : {
              skillId,
              local: node.attrs?.local !== false,
              installed: node.attrs?.installed !== false,
            },
      seenContent: true,
    }
  }

  let nextSeenContent = seenContent
  for (const child of node.content ?? []) {
    const result = scanLeadingSkillMention(child, nextSeenContent)
    if (result.skill) {
      return result
    }
    nextSeenContent = result.seenContent
  }

  return { skill: null, seenContent: nextSeenContent }
}

/**
 * 只有正文最开头的技能药丸才算「这条消息要用哪个技能」。前面已经有别的内容
 * 时，药丸只是被提到，不改写整条消息的意图。
 */
export function findLeadingSkillMention(
  node: EditorJSON | null | undefined,
): LeadingSkillMention | null {
  return scanLeadingSkillMention(node, false).skill
}
