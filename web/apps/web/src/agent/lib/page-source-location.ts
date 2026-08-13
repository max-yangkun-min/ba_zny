import { apiFetchText } from "../api/client"
import { listDir } from "../api/sessions"

export interface PageSourceLocationHint {
  path: string
  line: number
  column?: number
}

export interface VerifiedPageSourceLocation extends PageSourceLocationHint {
  snippet: string
}

const MAX_SOURCE_BYTES = 2 * 1024 * 1024
const BLOCKED_SEGMENTS = new Set([
  "node_modules",
  ".git",
  ".ssh",
  ".env",
  "secrets",
  "credentials",
])

export function isSafePageSourcePath(path: string): boolean {
  if (!path || path.length > 500 || path.startsWith("/") || path.includes("\\") || path.includes("\0")) {
    return false
  }
  const segments = path.split("/")
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        segment.startsWith(".") ||
        BLOCKED_SEGMENTS.has(segment.toLowerCase()),
    )
  ) {
    return false
  }
  return /\.(?:jsx|tsx)$/i.test(path)
}

export async function resolvePageSourceLocation(
  sessionId: string,
  hint: PageSourceLocationHint,
): Promise<VerifiedPageSourceLocation | null> {
  if (
    !isSafePageSourcePath(hint.path) ||
    !Number.isInteger(hint.line) ||
    hint.line < 1 ||
    (hint.column !== undefined && (!Number.isInteger(hint.column) || hint.column < 1))
  ) {
    return null
  }

  const readCandidate = async (path: string): Promise<VerifiedPageSourceLocation | null> => {
    if (!isSafePageSourcePath(path)) return null
    try {
      const content = await apiFetchText(
        `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(path)}`,
      )
      if (new TextEncoder().encode(content).byteLength > MAX_SOURCE_BYTES) return null
      const lines = content.split("\n")
      if (hint.line > lines.length) return null
      const selectedLine = lines[hint.line - 1] ?? ""
      if (hint.column !== undefined && hint.column > selectedLine.length + 1) return null
      const start = Math.max(0, hint.line - 3)
      const end = Math.min(lines.length, hint.line + 2)
      return {
        ...hint,
        path,
        snippet: lines
          .slice(start, end)
          .map((line, index) => `${start + index + 1}: ${line}`)
          .join("\n")
          .slice(0, 2000),
      }
    } catch {
      return null
    }
  }

  if (hint.path.includes("/")) {
    const direct = await readCandidate(hint.path)
    if (direct) return direct
  }

  // React Grab's Vite sourcemap result can contain only the source basename.
  // Resolve that hint against the authenticated workspace tree, but accept it
  // only when there is exactly one safe JSX/TSX match.
  const wantedName = hint.path.split("/").pop()?.toLowerCase()
  if (!wantedName) return null
  const directories = ["."]
  const matches: string[] = []
  let visitedEntries = 0
  let visitedDirectories = 0
  while (directories.length && visitedDirectories < 40 && visitedEntries <= 500) {
    const directory = directories.shift()!
    visitedDirectories += 1
    let entries: Awaited<ReturnType<typeof listDir>>
    try {
      entries = await listDir(sessionId, directory)
    } catch {
      return null
    }
    visitedEntries += entries.length
    if (visitedEntries > 500) return null
    for (const entry of entries) {
      if (entry.is_dir) {
        const segments = entry.path.split("/")
        if (segments.every((segment) => segment && !segment.startsWith(".") && !BLOCKED_SEGMENTS.has(segment.toLowerCase()))) {
          directories.push(entry.path)
        }
      } else if (entry.name.toLowerCase() === wantedName && isSafePageSourcePath(entry.path)) {
        matches.push(entry.path)
        if (matches.length > 1) return null
      }
    }
  }
  if (directories.length) return null
  return matches.length === 1 ? readCandidate(matches[0]) : null
}
