import { defaultRemarkPlugins, type StreamdownProps } from "streamdown"

const remarkPlugins: NonNullable<StreamdownProps["remarkPlugins"]> = [
  ...Object.values(defaultRemarkPlugins),
  function disableStrikethrough() {
    const data = this.data() as { micromarkExtensions?: unknown[] }
    data.micromarkExtensions ??= []
    data.micromarkExtensions.push({ disable: { null: ["strikethrough"] } })
  },
]

export const streamdownMarkdownOptions: Pick<StreamdownProps, "remarkPlugins" | "remend"> = {
  remarkPlugins,
  remend: { strikethrough: false },
}
