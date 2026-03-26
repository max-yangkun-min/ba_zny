import type { ComponentProps } from "react"
import { Streamdown } from "streamdown"
import { CardCodeBlock } from "../card/CardCodeBlock"

type StreamdownProps = ComponentProps<typeof Streamdown>

const SYSTEM_REMINDER_TAG = "system-reminder"
const HIDDEN_SYSTEM_REMINDER_TAGS: NonNullable<StreamdownProps["allowedTags"]> = {
  [SYSTEM_REMINDER_TAG]: [],
}
const HIDDEN_SYSTEM_REMINDER_COMPONENTS = {
  [SYSTEM_REMINDER_TAG]: () => null,
} as NonNullable<StreamdownProps["components"]>

export function MarkdownContent({ allowedTags, components, ...props }: StreamdownProps) {
  return (
    <Streamdown
      {...props}
      allowedTags={{
        ...(allowedTags ?? {}),
        ...HIDDEN_SYSTEM_REMINDER_TAGS,
      }}
      components={{
        code: CardCodeBlock,
        ...(components ?? {}),
        ...HIDDEN_SYSTEM_REMINDER_COMPONENTS,
      }}
    />
  )
}
