
export type MentionRef = { kind: "user" | "agent"; member_id: string }

export interface PickedMention {
  ref: MentionRef
  label: string
}

export function findMentionQuery(
  text: string,
  caret: number,
): { start: number; query: string } | null {
  const before = text.slice(0, caret)
  const at = before.lastIndexOf("@")
  if (at < 0) return null
  const prev = at === 0 ? "" : before[at - 1]
  if (prev && !/\s/.test(prev)) return null
  const query = before.slice(at + 1)
  if (/\s/.test(query)) return null
  return { start: at, query }
}

export function matchesMentionQuery(displayName: string, query: string): boolean {
  if (!query) return true
  return displayName.toLowerCase().includes(query.toLowerCase())
}

export function pruneMentions(
  text: string,
  picked: readonly PickedMention[],
): MentionRef[] {
  const seen = new Set<string>()
  const kept: MentionRef[] = []
  for (const { ref, label } of picked) {
    if (seen.has(ref.member_id)) continue
    if (!text.includes(`@${label}`)) continue
    seen.add(ref.member_id)
    kept.push(ref)
  }
  return kept
}

