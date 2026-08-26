import type { ComponentType } from "react"
import type { ToolCallInfo } from "../../../schemas/message"
import { formatToolName } from "../display-utils"
import { BashRenderer } from "./BashRenderer"
import { FileEditRenderer } from "./FileEditRenderer"
import { FileReadRenderer } from "./FileReadRenderer"
import { KbSearchRenderer } from "./KbSearchRenderer"
import { SearchRenderer } from "./SearchRenderer"
import { SubmitResultRenderer } from "./SubmitResultRenderer"

export interface ToolRendererProps {
  toolCall: ToolCallInfo
  sessionId?: string
}

type ToolRenderer = ComponentType<ToolRendererProps>

const RENDERERS = new Map<string, ToolRenderer>([
  ["Bash", BashRenderer],
  ["BgBash", BashRenderer],
  ["Edit", FileEditRenderer],
  ["MultiEdit", FileEditRenderer],
  ["Grep", SearchRenderer],
  ["KbSearch", KbSearchRenderer],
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
