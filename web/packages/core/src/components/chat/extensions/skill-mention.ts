import Mention from "@tiptap/extension-mention"
import { PluginKey } from "@tiptap/pm/state"

export interface SkillMentionAttrs {
  name: string
  description: string
}

export interface SkillSuggestionItem {
  name: string
  description: string
  local?: boolean
}

export const skillMentionSuggestionKey = new PluginKey("skillMentionSuggestion")

function getSkillMentionName(attrs: Partial<SkillMentionAttrs>) {
  return attrs.name || ""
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
          "data-name": node.attrs.name,
          "data-description": node.attrs.description,
        },
        getSkillMentionName(node.attrs),
      ],
    }
  },

  addAttributes() {
    return {
      name: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-name") || "",
        renderHTML: (attributes: SkillMentionAttrs) => ({ "data-name": attributes.name }),
      },
      description: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-description") || "",
        renderHTML: (attributes: SkillMentionAttrs) => ({
          "data-description": attributes.description,
        }),
      },
    }
  },
})
