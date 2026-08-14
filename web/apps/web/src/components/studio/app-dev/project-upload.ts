export const MAX_PROJECT_UPLOAD_FILES = 10_000
export const MAX_PROJECT_UPLOAD_FILE_SIZE = 500 * 1024 * 1024

const RESERVED_PROJECT_ROOTS = new Set([".agents", ".git", "项目资料"])

export function formatProjectUploadSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function folderUploadPath(webkitRelativePath: string, fileName: string): string {
  const normalized = webkitRelativePath.replaceAll("\\", "/")
  const parts = normalized.split("/").filter(Boolean)
  return parts.length > 1 ? parts.slice(1).join("/") : fileName
}

export function isReservedFolderUploadPath(path: string): boolean {
  return RESERVED_PROJECT_ROOTS.has(path.split("/", 1)[0] ?? "")
}
