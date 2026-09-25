import type { FinalArtifact, ResultFeedbackReason } from "@blade-hq/agent-client/internal"
import { createContext, useCallback, useContext } from "react"

/** 跟进建议、成果与结果评分的交互事件（宿主用来做埋点；SDK 不绑定任何分析厂商）。 */
export type FollowupInteractionEvent =
  | {
      type: "suggestions_shown"
      sessionId?: string
      assistantEntryId: string
      count: number
    }
  | {
      type: "suggestion_adopted"
      sessionId?: string
      assistantEntryId: string
      suggestionIndex: number
    }
  | {
      type: "artifact_shown"
      sessionId?: string
      assistantEntryId: string
      artifactIndex: number
      artifactKind: FinalArtifact["kind"]
    }
  | {
      type: "artifact_opened"
      sessionId?: string
      assistantEntryId: string
      artifactIndex: number
      artifactKind: FinalArtifact["kind"]
    }
  | {
      type: "artifact_download_started"
      sessionId?: string
      assistantEntryId: string
      artifactIndex: number
      artifactKind: "file"
    }
  | {
      type: "artifact_download_succeeded"
      sessionId?: string
      assistantEntryId: string
      artifactIndex: number
      artifactKind: "file"
    }
  | {
      type: "result_feedback_shown"
      sessionId?: string
      assistantEntryId: string
    }
  | {
      type: "result_feedback_submitted"
      sessionId?: string
      assistantEntryId: string
      helpful: boolean
      reason: ResultFeedbackReason | null
      updatedAt: string
    }

const FollowupInteractionContext = createContext<((event: FollowupInteractionEvent) => void) | undefined>(
  undefined,
)

export const FollowupInteractionProvider = FollowupInteractionContext.Provider

/** 发出交互事件；宿主回调抛错不影响用户的点击或下载。 */
export function useFollowupInteraction(): (event: FollowupInteractionEvent) => void {
  const callback = useContext(FollowupInteractionContext)
  return useCallback(
    (event: FollowupInteractionEvent) => {
      try {
        callback?.(event)
      } catch {
        // 宿主的分析回调不得阻断交互。
      }
    },
    [callback],
  )
}
