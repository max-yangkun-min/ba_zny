import Mention from "@tiptap/extension-mention"
import type { PluginRef } from "@blade-hq/agent-client"

export interface PluginSuggestionError { kind: "pluginError"; message: string }
export function isPluginSuggestionError(value: unknown): value is PluginSuggestionError {
  return Boolean(value && typeof value === "object" && (value as { kind?: unknown }).kind === "pluginError")
}
export interface PluginSuggestionItem extends PluginRef {
  kind: "plugin"
  name: string
  display_name: string
  description?: string
  icon?: string
}
export function isPluginSuggestionItem(value: unknown): value is PluginSuggestionItem {
  return Boolean(value && typeof value === "object" && (value as { kind?: unknown }).kind === "plugin")
}
export const PluginMention = Mention.extend({
  name: "pluginMention",
  addOptions() {
    return { ...this.parent?.(), deleteTriggerWithBackspace: true, suggestions: this.parent?.().suggestions ?? [], suggestion: { ...this.parent?.().suggestion, char: "@" }, HTMLAttributes: { class: "file-mention-pill" },
      renderText: ({ node }) => `@${node.attrs.label}`,
      renderHTML: ({ node }) => ["span", { class: "file-mention-pill", "data-plugin-ref": JSON.stringify(node.attrs) }, `@${node.attrs.label}`],
    }
  },
  addAttributes() {
    return Object.fromEntries(["provider", "plugin", "server", "id", "label"].map((key) => [key, {
      default: key === "provider" ? "plugin" : "",
      parseHTML: (element: HTMLElement) => {
        try { return JSON.parse(element.getAttribute("data-plugin-ref") ?? "{}")[key] ?? "" } catch { return "" }
      },
    }]))
  },
  parseHTML() { return [{ tag: "span[data-plugin-ref]" }] },
  addProseMirrorPlugins() { return [] },
})
