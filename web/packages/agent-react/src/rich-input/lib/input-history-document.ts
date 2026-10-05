import { normalizeTopicAssetRefs } from "@blade-hq/agent-client"
import type { EditorJSON } from "./composer-content"

/** Copy only the composer schema. Stored JSON must never introduce arbitrary nodes or attrs. */
export function copyEditorDocument(value: unknown): EditorJSON | null {
  const attributes: Record<string, Record<string, string>> = {
    pluginMention: { provider: "string", plugin: "string", server: "string", id: "string", label: "string" },
    fileMention: { path: "string", name: "string" },
    kbMention: { kbId: "number", name: "string" },
    topicAssetMention: { topic_id: "string", path: "string" },
    skillMention: { skillId: "string", displayName: "string", description: "string", local: "boolean", installed: "boolean" },
    workflowMention: { name: "string" },
  }
  const copy = (input: unknown, parent: string | null): EditorJSON | null => {
    if (!input || typeof input !== "object" || Array.isArray(input)) return null
    const node = input as EditorJSON
    const type = node.type
    if (!type || (parent === null ? type !== "doc" : parent === "doc" ? type !== "paragraph" : !["text", "hardBreak", ...Object.keys(attributes)].includes(type))) return null
    if (type === "doc" || type === "paragraph") {
      if (!Array.isArray(node.content) && node.content !== undefined) return null
      const content: EditorJSON[] = []
      for (const child of node.content ?? []) {
        const copied = copy(child, type)
        if (!copied) return null
        content.push(copied)
      }
      return { type, content }
    }
    if (node.content !== undefined) return null
    if (type === "text") {
      if (typeof node.text !== "string" || !node.text) return null
      const marks = node.marks?.filter((mark) => ["bold", "italic", "strike", "code", "underline"].includes(mark.type)).map((mark) => ({ type: mark.type }))
      return { type, text: node.text, ...(marks?.length ? { marks } : {}) }
    }
    if (type === "hardBreak") return { type }
    const attrs: Record<string, unknown> = {}
    if (!node.attrs || typeof node.attrs !== "object" || Array.isArray(node.attrs)) return null
    for (const [key, expected] of Object.entries(attributes[type])) {
      const attr = node.attrs[key]
      if (attr === undefined) continue
      if ((expected === "string" && typeof attr !== "string") ||
          (expected === "number" && typeof attr !== "number") ||
          (expected === "boolean" && typeof attr !== "boolean")) return null
      attrs[key] = attr
    }
    if (type === "kbMention" && !(Number.isInteger(attrs.kbId) && (attrs.kbId as number) > 0)) return null
    if (type === "topicAssetMention" && normalizeTopicAssetRefs([attrs]).length !== 1) return null
    return { type, attrs }
  }
  try { return copy(value, null) } catch { return null }
}
