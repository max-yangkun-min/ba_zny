/**
 * 协同输入框里的 `@` 选人。
 *
 * 提及是**结构化的成员标识**，不靠文本匹配——重名、改名、退群都会让文本匹配出错，
 * 而那种错在发出去之前没人看得见。这里的三个函数只负责输入框侧的记账：什么时候
 * 弹菜单、菜单里显示谁、发送时哪些提及还算数。
 */

export type MentionRef = { kind: "user" | "agent"; member_id: string }

export interface PickedMention {
  ref: MentionRef
  /** 插进文本里的那个名字，用来判断用户后来有没有把它删掉。 */
  label: string
}

/**
 * 找出光标前正在输入的 `@` 片段。
 *
 * 只认「行首或空白之后的 @」——邮箱、路径里的 @ 不该弹菜单。片段里出现空白就
 * 结束，所以名字里带空格的成员靠继续打字选不中，得从菜单里点。
 */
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

/** 成员是否匹配当前输入的片段。空片段匹配全部，让 `@` 一敲就看到所有人。 */
export function matchesMentionQuery(displayName: string, query: string): boolean {
  if (!query) return true
  return displayName.toLowerCase().includes(query.toLowerCase())
}

/**
 * 发送前把"记下来的提及"和"文本里还剩什么"对齐。
 *
 * 选中之后又把名字删掉的，不该还带着那条提及发出去。反过来只在文本里手打
 * `@名字` 不会产生提及——提及必须是结构化的成员标识，不靠文本匹配（重名、改名、
 * 退群都会让文本匹配出错）。
 */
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

