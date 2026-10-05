import { normalizePluginRefs, type PluginRef, normalizeTopicAssetRefs, type TopicAssetRef, type SkillMentionAvailability } from "@blade-hq/agent-client"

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
    return skillId ? `<skill>${skillId}</skill>` : ""
  }

  if (node.type === "workflowMention") {
    const name = typeof node.attrs?.name === "string" ? node.attrs.name : ""
    return name ? `运行工作流 ${name}` : ""
  }

  if (node.type === "pluginMention") return `@${node.attrs?.label ?? ""}`

  if (node.type === "topicAssetMention") {
    const path = typeof node.attrs?.path === "string" ? node.attrs.path : ""
    return path ? `@${path}` : ""
  }

  if (node.type === "kbMention") {
    // 用户原话里保留「@库名」就够了，库 id 单独走 kb_ids 字段随消息发给后端。
    const name = kbMentionName(node)
    return name ? `@${name}` : ""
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

  if (node.type === "pluginMention") return { skill: null, seenContent }
  if (node.type === "topicAssetMention") return { skill: null, seenContent }

  if (node.type === "kbMention") {
    // 「@知识库 /技能 …」里技能仍算开头：知识库药丸只是圈定检索范围，不是正文。
    return { skill: null, seenContent }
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

export interface KbMentionRef {
  kbId: number
  name: string
}

function kbMentionName(node: EditorJSON): string {
  const name = typeof node.attrs?.name === "string" ? node.attrs.name.trim() : ""
  if (name) return name
  const kbId = node.attrs?.kbId
  return typeof kbId === "number" && kbId > 0 ? `知识库 #${kbId}` : ""
}

/**
 * 收集正文里所有知识库药丸（按出现顺序去重）。位置不限——不像技能只认开头，
 * 用户在句中 @ 一个库同样是在圈定这条消息的检索范围。
 */
export function collectKbMentions(node: EditorJSON | null | undefined): KbMentionRef[] {
  const result: KbMentionRef[] = []
  const seen = new Set<number>()
  const visit = (current: EditorJSON | null | undefined) => {
    if (!current) return
    if (current.type === "kbMention") {
      const kbId = current.attrs?.kbId
      if (typeof kbId === "number" && Number.isInteger(kbId) && kbId > 0 && !seen.has(kbId)) {
        seen.add(kbId)
        result.push({ kbId, name: kbMentionName(current) })
      }
      return
    }
    for (const child of current.content ?? []) visit(child)
  }
  visit(node)
  return result
}

/**
 * 输入历史（ArrowUp/ArrowDown 召回）只存了序列化后的纯文本——知识库药丸序列化
 * 成 `@库名` 就是普通文字，`kbId` 早就丢了。召回时如果只是把文字塞回编辑器，
 * 画面上看着还是 `@库名`，但已经是纯文本、不是真的 kbMention 节点，
 * `collectKbMentions` 找不到，后端就不会收到这次显式的知识库 Context 声明。
 *
 * 这里按文字里 `@库名` 出现的位置，把召回时一并存下来的 `kbMentions` 换回真的
 * kbMention 节点，其余部分照旧当纯文本——只在能找到对应文字的地方才替换，
 * 找不到就原样留成文字，不强行拼接、不假装恢复成功。
 */
export function buildEditorDocumentWithKbMentions(
  text: string,
  kbMentions: readonly KbMentionRef[],
): EditorJSON {
  return {
    type: "doc",
    content: text.split("\n").map((line) => ({
      type: "paragraph",
      content: line ? buildLineContentWithKbMentions(line, kbMentions) : [],
    })),
  }
}

function buildLineContentWithKbMentions(
  line: string,
  kbMentions: readonly KbMentionRef[],
): EditorJSON[] {
  if (kbMentions.length === 0) {
    return [{ type: "text", text: line }]
  }
  type Match = { start: number; end: number; kbId: number; name: string }
  const matches: Match[] = []
  for (const mention of kbMentions) {
    if (!mention.name) continue
    const marker = `@${mention.name}`
    const index = line.indexOf(marker)
    if (index === -1) continue
    // 已经被更早的 mention 占用的区间不再重复匹配（比如库名互为子串的极端情况）。
    if (matches.some((m) => index < m.end && index + marker.length > m.start)) continue
    matches.push({ start: index, end: index + marker.length, kbId: mention.kbId, name: mention.name })
  }
  if (matches.length === 0) {
    return [{ type: "text", text: line }]
  }
  matches.sort((a, b) => a.start - b.start)
  const content: EditorJSON[] = []
  let cursor = 0
  for (const match of matches) {
    if (match.start > cursor) {
      content.push({ type: "text", text: line.slice(cursor, match.start) })
    }
    content.push({ type: "kbMention", attrs: { kbId: match.kbId, name: match.name } })
    cursor = match.end
  }
  if (cursor < line.length) {
    content.push({ type: "text", text: line.slice(cursor) })
  }
  return content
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

export function buildEditorDocumentWithMentions(text: string, kbMentions: readonly KbMentionRef[] = [], topicAssetRefs: readonly TopicAssetRef[] = []): EditorJSON {
  const doc = buildEditorDocumentWithKbMentions(text, kbMentions)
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
