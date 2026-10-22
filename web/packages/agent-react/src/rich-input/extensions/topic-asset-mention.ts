import Mention from "@tiptap/extension-mention"
import type { TopicAssetRef } from "@blade-hq/agent-client"

export interface TopicAssetSuggestionItem extends TopicAssetRef { kind: "topicAsset"; name: string }
export interface TopicAssetSuggestionError { kind: "topicAssetError"; message: string }
export function isTopicAssetSuggestionItem(value: unknown): value is TopicAssetSuggestionItem {
  return typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "topicAsset"
}
export function isTopicAssetSuggestionError(value: unknown): value is TopicAssetSuggestionError {
  return typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "topicAssetError"
}
/** The existing file completion owns @. This node only stores the explicit identity. */
export const TopicAssetMention = Mention.extend({
  name: "topicAssetMention",
  addOptions() {
    return {
      ...this.parent?.(),
      HTMLAttributes: { class: "file-mention-pill topic-asset-mention-pill" },
      deleteTriggerWithBackspace: true,
      suggestions: this.parent?.().suggestions ?? [],
      suggestion: { ...this.parent?.().suggestion, char: "@" },
      renderText: ({ node }) => `@${node.attrs.path}`,
      renderHTML: ({ options, node }) => ["span", {
        ...options.HTMLAttributes,
        class: "file-mention-pill topic-asset-mention-pill",
        "data-topic-id": node.attrs.topic_id,
        "data-path": node.attrs.path,
        title: `工作空间资产：${node.attrs.path}`,
      }, `@${node.attrs.path}`],
    }
  },
  addAttributes() {
    return {
      topic_id: { default: "", parseHTML: (element: HTMLElement) => element.getAttribute("data-topic-id") || "", renderHTML: (attrs: TopicAssetRef) => ({ "data-topic-id": attrs.topic_id }) },
      path: { default: "", parseHTML: (element: HTMLElement) => element.getAttribute("data-path") || "", renderHTML: (attrs: TopicAssetRef) => ({ "data-path": attrs.path }) },
    }
  },
  addProseMirrorPlugins() { return [] },
})
