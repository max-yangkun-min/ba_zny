export const FEEDBACK_KINDS = [
  ["error", "出错了"],
  ["experience", "不好用"],
  ["feature", "想要新功能"],
  ["other", "其他"],
] as const

export type FeedbackKind = (typeof FEEDBACK_KINDS)[number][0]

export function feedbackKindLabel(kind: FeedbackKind | null | undefined) {
  return FEEDBACK_KINDS.find(([value]) => value === kind)?.[1]
}

/** Capture the session before entering the feedback page and losing the chat route. */
export function feedbackSessionFromPath(path: string): string | undefined {
  return /^(?:\/chat|\/p\/[^/]+\/chat|\/sol\/[^/]+\/sess)\/([a-zA-Z0-9_-]+)\/?$/.exec(path)?.[1]
}
