import type { BladeSourceLocation } from "./protocol"

export interface SourcePathOptions {
  viteRoot: string
  workspaceRoot: string
}

const normalizeSlashes = (value: string) => value.replaceAll("\\", "/")

const normalizeAbsolutePath = (value: string): string | null => {
  const slashPath = normalizeSlashes(value)
  const drive = slashPath.match(/^([A-Za-z]:)(\/.*)$/)
  const prefix = drive?.[1] ?? (slashPath.startsWith("/") ? "" : null)
  if (prefix === null) return null
  const body = drive?.[2] ?? slashPath
  const parts: string[] = []
  for (const part of body.split("/")) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (parts.length === 0) return null
      parts.pop()
    } else {
      parts.push(part)
    }
  }
  return `${prefix}/${parts.join("/")}`
}

const isWithin = (path: string, root: string) => path === root || path.startsWith(`${root}/`)

const decodePath = (value: string): string | null => {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

export const normalizeSourceLocation = (
  filePath: string | null,
  lineNumber: number | null,
  columnNumber: number | null,
  options: SourcePathOptions,
): BladeSourceLocation | undefined => {
  if (!filePath || !Number.isInteger(lineNumber) || (lineNumber ?? 0) < 1) return undefined
  const root = normalizeAbsolutePath(options.viteRoot)
  const workspaceRoot = normalizeAbsolutePath(options.workspaceRoot)
  if (!root || !workspaceRoot || !isWithin(root, workspaceRoot)) return undefined

  let rawPath = filePath.trim().split(/[?#]/, 1)[0] ?? ""
  let explicitlyAbsolute = false
  if (rawPath.startsWith("file://")) {
    explicitlyAbsolute = true
    try {
      rawPath = new URL(rawPath).pathname
    } catch {
      return undefined
    }
  } else if (rawPath.startsWith("/@fs/")) {
    explicitlyAbsolute = true
    rawPath = rawPath.slice(4)
  }
  const decodedPath = decodePath(rawPath)
  if (!decodedPath || decodedPath.includes("\0")) return undefined
  const slashPath = normalizeSlashes(decodedPath)
  if (slashPath.split("/").some((part) => part === "." || part === "..")) return undefined
  if (!slashPath.includes("/")) {
    if (slashPath.length > 500 || !/\.(?:jsx|tsx)$/i.test(slashPath)) return undefined
    const source: BladeSourceLocation = { path: slashPath, line: lineNumber as number }
    if (Number.isInteger(columnNumber) && (columnNumber ?? 0) >= 1) {
      source.column = columnNumber as number
    }
    return source
  }
  const isAbsolute = slashPath.startsWith("/") || /^[A-Za-z]:\//.test(slashPath)
  let absolute = normalizeAbsolutePath(
    isAbsolute
      ? slashPath
      : slashPath.startsWith("src/")
        ? `${root}/${slashPath}`
        : `${root}/src/${slashPath}`,
  )
  // React source metadata commonly uses /src/App.tsx to mean Vite-root-relative.
  // Preserve real absolute paths under the workspace; only reinterpret a leading slash
  // when it cannot name a path within that workspace.
  if (
    absolute &&
    !explicitlyAbsolute &&
    slashPath.startsWith("/") &&
    !isWithin(absolute, workspaceRoot)
  ) {
    absolute = normalizeAbsolutePath(`${root}/${slashPath.slice(1)}`)
  }
  if (!absolute || !isWithin(absolute, root) || !isWithin(absolute, workspaceRoot)) return undefined
  const relative = absolute.slice(workspaceRoot.length).replace(/^\//, "")
  if (!relative || relative.length > 500 || !/\.(?:jsx|tsx)$/i.test(relative)) return undefined

  const source: BladeSourceLocation = { path: relative, line: lineNumber as number }
  if (Number.isInteger(columnNumber) && (columnNumber ?? 0) >= 1) source.column = columnNumber as number
  return source
}
