import { getAuthedUrl } from "../api/client"

function isAbsoluteAssetUrl(src: string, hasFileContext: boolean): boolean {
  return src.startsWith("//") || src.startsWith("#") ||
    (src.startsWith("/") && (!hasFileContext || src.startsWith("/api/"))) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(src)
}

function normalizeWorkspacePath(path: string): string {
  const stack: string[] = []
  for (const segment of path.split("/")) {
    if (!segment || segment === ".") continue
    if (segment === "..") stack.pop()
    else stack.push(segment)
  }
  return stack.join("/")
}

/** Resolve a markdown asset against its file, or the workspace root for chat messages. */
export function resolveSessionMarkdownAssetUrl(
  rawSrc: string,
  sessionId: string | null | undefined,
  baseFilePath?: string,
): string {
  const src = rawSrc.trim()
  if (!sessionId || !src || isAbsoluteAssetUrl(src, Boolean(baseFilePath))) return rawSrc

  const splitAt = src.search(/[?#]/)
  const rawPath = splitAt === -1 ? src : src.slice(0, splitAt)
  const suffix = splitAt === -1 ? "" : src.slice(splitAt)
  let path = rawPath
  try {
    path = decodeURIComponent(rawPath)
  } catch {
    // Keep malformed escapes as literal file names.
  }

  const baseDir = baseFilePath?.slice(0, baseFilePath.lastIndexOf("/") + 1) ?? ""
  const normalizedPath = normalizeWorkspacePath(path.startsWith("/") ? path : `${baseDir}${path}`)
  if (!normalizedPath) return rawSrc

  const hashIndex = suffix.indexOf("#")
  const query = hashIndex === -1 ? suffix : suffix.slice(0, hashIndex)
  const hash = hashIndex === -1 ? "" : suffix.slice(hashIndex)
  const authedUrl = getAuthedUrl(
    `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(normalizedPath)}${query}`,
  )
  return `${authedUrl}${hash}`
}
