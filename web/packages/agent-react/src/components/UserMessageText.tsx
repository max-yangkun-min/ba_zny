import { parseSkillMessage, type SkillRef } from "@blade-hq/agent-client"
import type { ReactNode } from "react"
import { useBladeHost } from "../context"

export function UserMessageText({
  text,
  skillRefs,
  resolveSkillName,
  renderText,
}: {
  text: string
  skillRefs?: readonly SkillRef[]
  resolveSkillName?: (skillId: string) => string | undefined
  renderText: (body: string) => ReactNode
}) {
  const host = useBladeHost()
  const resolve = resolveSkillName ?? host.resolveSkillName
  const { skills, body } = parseSkillMessage(text, skillRefs)
  return (
    <>
      {skills.length > 0 && (
        <div className="flex flex-wrap gap-1.5" aria-label="技能">
          {skills.map(({ id, label }) => (
            <span key={id} data-skill-id={id} className="max-w-full break-words rounded-full border border-border bg-muted px-2 py-0.5 text-xs text-foreground">
              {label?.trim() || resolve?.(id)?.trim() || id}
            </span>
          ))}
        </div>
      )}
      {body.trim() && renderText(body)}
    </>
  )
}
