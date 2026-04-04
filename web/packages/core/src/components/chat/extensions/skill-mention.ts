import Mention from "@tiptap/extension-mention"
import { PluginKey } from "@tiptap/pm/state"

export interface SkillMentionAttrs {
  skillId: string
  description: string
}

export interface SkillSuggestionItem {
  skillId: string
  description: string
  local?: boolean
}

export const skillMentionSuggestionKey = new PluginKey("skillMentionSuggestion")

function getSkillMentionName(attrs: Partial<SkillMentionAttrs>) {
  return attrs.skillId || ""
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
          "data-description": node.attrs.description,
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
