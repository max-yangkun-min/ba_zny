import Mention from "@tiptap/extension-mention"

export interface KbMentionAttrs {
  kbId: number
  name: string
}

/** `@` 补全菜单里的知识库候选；和文件条目共用一个菜单，用 `kind` 区分。 */
export interface KbSuggestionItem {
  kind: "kb"
  kbId: number
  name: string
  description: string
}

export function isKbSuggestionItem(value: unknown): value is KbSuggestionItem {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "kb" &&
    typeof (value as { kbId?: unknown }).kbId === "number"
  )
}

function getKbMentionName(attrs: Partial<KbMentionAttrs>) {
  return attrs.name || (attrs.kbId != null ? `知识库 #${attrs.kbId}` : "")
}

/**
 * 输入框里的「@知识库」药丸。触发字符 `@` 由 FileMention 的补全菜单负责
 * （知识库和文件是同一个菜单的两个分组），所以这里不再挂自己的 suggestion
 * 插件——挂了会和文件补全抢同一个 `@`。
 */
export const KbMention = Mention.extend({
  name: "kbMention",

  addOptions() {
    const parentOptions = this.parent?.()

    return {
      ...parentOptions,
      HTMLAttributes: {
        ...(parentOptions?.HTMLAttributes ?? {}),
        class: "kb-mention-pill",
      },
      deleteTriggerWithBackspace: true,
      // 只为满足 Mention 的选项类型；下面 addProseMirrorPlugins 返回空，不会真的装上。
      suggestion: { ...(parentOptions?.suggestion ?? {}), char: "@" },
      suggestions: parentOptions?.suggestions ?? [],
      renderText: ({ node }) => `@${getKbMentionName(node.attrs)}`,
      renderHTML: ({ options, node }) => [
        "span",
        {
          ...(options.HTMLAttributes ?? {}),
          class: "kb-mention-pill",
          "data-kb-id": String(node.attrs.kbId ?? ""),
          "data-name": node.attrs.name,
        },
        `@${getKbMentionName(node.attrs)}`,
      ],
    }
  },

  addAttributes() {
    return {
      kbId: {
        default: 0,
        parseHTML: (element: HTMLElement) => Number(element.getAttribute("data-kb-id") || 0),
        renderHTML: (attributes: KbMentionAttrs) => ({ "data-kb-id": String(attributes.kbId) }),
      },
      name: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-name") || "",
        renderHTML: (attributes: KbMentionAttrs) => ({ "data-name": attributes.name }),
      },
    }
  },

  addProseMirrorPlugins() {
    return []
  },
})
