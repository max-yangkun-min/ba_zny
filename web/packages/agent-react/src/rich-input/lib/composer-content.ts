import { normalizePluginRefs, type PluginRef, normalizeMessageRefs, type MessageRef, normalizeTopicAssetRefs, type TopicAssetRef, type SkillMentionAvailability } from "@blade-hq/agent-client"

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
  marks?: { type: string }[]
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
    return skillId ? `@${node.attrs?.displayName || skillId}` : ""
  }

  if (node.type === "pluginMention") return `@${node.attrs?.label ?? ""}`

  if (node.type === "topicAssetMention") {
    const path = typeof node.attrs?.path === "string" ? node.attrs.path : ""
    return path ? `@${path}` : ""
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

  if (node.type === "hardBreak" || node.type === "fileMention") {
    return { skill: null, seenContent: true }
  }

  if (node.type === "pluginMention") return { skill: null, seenContent }
  if (node.type === "topicAssetMention") return { skill: null, seenContent }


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

/** Asset identity travels separately; no metadata or retrieval instruction enters the user's text. */
export function collectTopicAssetMentions(node: EditorJSON | null | undefined): TopicAssetRef[] {
  const refs: unknown[] = []
  const visit = (current: EditorJSON | null | undefined) => {
    if (!current) return
    if (current.type === "topicAssetMention") refs.push(current.attrs)
    for (const child of current.content ?? []) visit(child)
  }
  visit(node)
  return normalizeTopicAssetRefs(refs)
}

export function buildEditorDocumentWithMentions(text: string, topicAssetRefs: readonly TopicAssetRef[] = []): EditorJSON {
  const doc = buildEditorDocument(text)
  const replace = (node: EditorJSON): EditorJSON[] => {
    if (node.type !== "text") return [{ ...node, ...(node.content ? { content: node.content.flatMap(replace) } : {}) }]
    let nodes: EditorJSON[] = [node]
    for (const ref of topicAssetRefs) {
      nodes = nodes.flatMap((part) => {
        if (part.type !== "text" || !part.text) return [part]
        const marker = `@${ref.path}`
        const index = part.text.indexOf(marker)
        if (index < 0) return [part]
        return [
          ...(index ? [{ type: "text", text: part.text.slice(0, index) }] : []),
          { type: "topicAssetMention", attrs: { topic_id: ref.topic_id, path: ref.path } },
          ...(index + marker.length < part.text.length ? [{ type: "text", text: part.text.slice(index + marker.length) }] : []),
        ]
      })
    }
    return nodes
  }
  return replace(doc)[0]
}

/** Switching the explicitly selected topic must not leave pills from the previous one. */
export function retainTopicAssetMentions(node: EditorJSON, topicId: string | null): EditorJSON {
  return {
    ...node,
    ...(node.content ? {
      content: node.content
        .filter((child) => child.type !== "topicAssetMention" || child.attrs?.topic_id === topicId)
        .map((child) => retainTopicAssetMentions(child, topicId)),
    } : {}),
  }
}

export function collectPluginMentions(node: EditorJSON | null | undefined): PluginRef[] {
  const refs: unknown[] = []
  const visit = (current: EditorJSON | null | undefined) => {
    if (!current) return
    if (current.type === "pluginMention") refs.push(current.attrs)
    current.content?.forEach(visit)
  }
  visit(node)
  return normalizePluginRefs(refs)
}

export function buildEditorDocument(text: string): EditorJSON {
  return { type: "doc", content: text.split("\n").map((line) => ({ type: "paragraph", content: line ? [{ type: "text", text: line }] : [] })) }
}


/** Mention identity is separate from user intent; position never implies execution. */
export function collectMessageMentions(node: EditorJSON | null | undefined): MessageRef[] {
  const refs: unknown[] = []
  const visit = (current: EditorJSON | null | undefined) => {
    if (!current) return
    if (current.type === "pluginMention") refs.push(current.attrs)
    if (current.type === "skillMention") refs.push({
      provider: "skill", id: current.attrs?.skillId,
      label: current.attrs?.displayName || current.attrs?.skillId,
    })
    current.content?.forEach(visit)
  }
  visit(node)
  return normalizeMessageRefs(refs)
}


/** Only plugin selections persist into the next message. */
export function buildPluginSelectionDocument(refs: readonly MessageRef[]): EditorJSON {
  return { type: "doc", content: [{ type: "paragraph", content: normalizePluginRefs(refs).flatMap((ref) => [
    { type: "pluginMention", attrs: { ...ref } }, { type: "text", text: " " },
  ]) }] }
}
