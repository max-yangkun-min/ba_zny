import type { Editor } from "@tiptap/react"
import { exitSuggestion } from "@tiptap/suggestion"
import { useEffect, useRef } from "react"
import { useChatRenderMode } from "../chat/runtime/environment"
import { skillMentionSuggestionKey } from "./extensions/skill-mention"

/** 切换渲染模式（普通 / 精简 / 开发者）时收起正在显示的技能菜单。 */
export function useDismissSkillSuggestionsOnModeChange(editor: Editor | null): void {
  const renderMode = useChatRenderMode()
  const previousRef = useRef(renderMode)
  useEffect(() => {
    if (previousRef.current === renderMode) return
    previousRef.current = renderMode
    if (editor && !editor.isDestroyed && skillMentionSuggestionKey.getState(editor.state)?.active) {
      exitSuggestion(editor.view, skillMentionSuggestionKey)
    }
  }, [editor, renderMode])
}
