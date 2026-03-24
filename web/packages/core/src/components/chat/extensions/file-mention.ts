import Mention from "@tiptap/extension-mention"
import { PluginKey } from "@tiptap/pm/state"

export interface FileMentionAttrs {
  path: string
  name: string
}

export interface FileSuggestionItem {
  path: string
  name: string
  is_dir: boolean
}

export const fileMentionSuggestionKey = new PluginKey("fileMentionSuggestion")

function getFileMentionName(attrs: Partial<FileMentionAttrs>) {
  return attrs.name || attrs.path || ""
}

export const FileMention = Mention.extend({
  name: "fileMention",

  addOptions() {
    const parentOptions = this.parent?.()

    return {
      ...parentOptions,
      HTMLAttributes: {
        ...(parentOptions?.HTMLAttributes ?? {}),
        class: "file-mention-pill",
      },
      deleteTriggerWithBackspace: true,
      suggestion: {
        ...(parentOptions?.suggestion ?? {}),
        char: "@",
        pluginKey: fileMentionSuggestionKey,
      },
      suggestions: parentOptions?.suggestions ?? [],
      renderText: ({ node }) => `@${getFileMentionName(node.attrs)}`,
      renderHTML: ({ options, node }) => [
        "span",
        {
          ...(options.HTMLAttributes ?? {}),
          class: "file-mention-pill",
          "data-name": node.attrs.name,
          "data-path": node.attrs.path,
        },
        getFileMentionName(node.attrs),
      ],
    }
  },

  addAttributes() {
    return {
      path: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-path") || "",
        renderHTML: (attributes: FileMentionAttrs) => ({ "data-path": attributes.path }),
      },
      name: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-name") || "",
        renderHTML: (attributes: FileMentionAttrs) => ({ "data-name": attributes.name }),
      },
    }
  },
})
