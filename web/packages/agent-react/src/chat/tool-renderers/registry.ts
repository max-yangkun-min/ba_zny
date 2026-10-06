import type { ComponentType } from "react"
import type { ToolRendererProps } from "../customization"
import { formatToolName } from "../display-utils"
import { BashRenderer } from "./BashRenderer"
import { FileEditRenderer } from "./FileEditRenderer"
import { FileReadRenderer } from "./FileReadRenderer"
import { SearchRenderer } from "./SearchRenderer"
import { SubmitResultRenderer } from "./SubmitResultRenderer"

export type { ToolRendererProps }

type ToolRenderer = ComponentType<ToolRendererProps>

const RENDERERS = new Map<string, ToolRenderer>([
  ["Bash", BashRenderer],
  ["BgBash", BashRenderer],
  ["Edit", FileEditRenderer],
  ["MultiEdit", FileEditRenderer],
  ["Grep", SearchRenderer],
  ["Glob", SearchRenderer],
  ["Ls", SearchRenderer],
  ["Read", FileReadRenderer],
  ["WebFetch", SearchRenderer],
  ["WebSearch", SearchRenderer],
  ["Write", FileEditRenderer],
  ["submit_result", SubmitResultRenderer],
])

export function getRenderer(toolName: string): ToolRenderer | null {
  return RENDERERS.get(formatToolName(toolName)) ?? null
}
