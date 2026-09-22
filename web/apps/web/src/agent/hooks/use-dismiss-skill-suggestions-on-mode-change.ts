import type { Editor } from "@tiptap/react"
import { exitSuggestion } from "@tiptap/suggestion"
import { useEffect } from "react"
import { useRenderModeStore } from "../../stores/render-mode-store"
import { skillMentionSuggestionKey } from "../components/chat/extensions/skill-mention"

export function useDismissSkillSuggestionsOnModeChange(editor: Editor | null): void {
  useEffect(() => {
    if (!editor) return
    return useRenderModeStore.subscribe((state, previous) => {
      if (
        state.renderMode !== previous.renderMode &&
        !editor.isDestroyed &&
        skillMentionSuggestionKey.getState(editor.state)?.active
      ) {
        exitSuggestion(editor.view, skillMentionSuggestionKey)
      }
    })
  }, [editor])
}
