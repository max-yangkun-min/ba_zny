import { resolveSessionMarkdownAssetUrl as resolveWithClient } from "@blade-hq/agent-react/internal"
import { getAuthedUrl } from "../api/client"

export function resolveSessionMarkdownAssetUrl(
  rawSrc: string,
  sessionId: string | null | undefined,
  baseFilePath?: string,
): string {
  return resolveWithClient(rawSrc, sessionId, baseFilePath, getAuthedUrl)
}
