// Must match the server's per-file upload limit
// (ba/internal/server/workspace_write.go: maxUploadPerFile).
export const ATTACHMENT_SIZE_LIMIT_BYTES = 1024 * 1024 * 1024

export type OversizedFileInfo = {
  name: string
  size: number
}

export function formatFileSize(size: number) {
  if (size < 1024) {
    return `${size} B`
  }
  if (size < 1024 * 1024) {
    return `${(size / 1024).toFixed(size >= 100 * 1024 ? 0 : 1)} KB`
  }
  if (size < 1024 * 1024 * 1024) {
    return `${(size / (1024 * 1024)).toFixed(size >= 10 * 1024 * 1024 ? 0 : 1)} MB`
  }
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

export function splitFilesBySize(
  files: FileList | File[],
  limitBytes: number = ATTACHMENT_SIZE_LIMIT_BYTES,
) {
  const accepted: File[] = []
  const rejected: OversizedFileInfo[] = []

  for (const file of Array.from(files)) {
    if (file.size <= limitBytes) {
      accepted.push(file)
      continue
    }
    rejected.push({
      name: file.webkitRelativePath || file.name || "未命名文件",
      size: file.size,
    })
  }

  return { accepted, rejected }
}
