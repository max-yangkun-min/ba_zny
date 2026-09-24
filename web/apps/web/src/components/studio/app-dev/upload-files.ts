import {
  formatProjectUploadSize,
  MAX_PROJECT_UPLOAD_FILE_SIZE,
  MAX_PROJECT_UPLOAD_FILES,
} from "./project-upload"

/** 新建项目弹窗里「选择文件 / 文件夹 / 拖放」的解析与校验，纯函数，不含界面状态。 */
export interface UploadedFileEntry {
  key: string
  type: "folder" | "file"
  name: string
  fileCount: number
  size: number
  indices: number[]
}

export async function collectDroppedFiles(dataTransfer: DataTransfer): Promise<File[]> {
  const entries = Array.from(dataTransfer.items)
    .map((item) => item.webkitGetAsEntry())
    .filter((entry): entry is FileSystemEntry => Boolean(entry))

  if (entries.length === 0) return Array.from(dataTransfer.files)

  const nestedFiles = await Promise.all(entries.map((entry) => readDroppedEntry(entry)))
  return nestedFiles.flat()
}

async function readDroppedEntry(entry: FileSystemEntry, parentPath = ""): Promise<File[]> {
  if (entry.isFile) {
    const file = await readDroppedFile(entry as FileSystemFileEntry)
    const relativeName = parentPath ? `${parentPath}/${file.name}` : file.name
    return [new File([file], relativeName, { type: file.type, lastModified: file.lastModified })]
  }

  if (!entry.isDirectory) return []

  const directoryPath = parentPath ? `${parentPath}/${entry.name}` : entry.name
  const children = await readDroppedDirectory(entry as FileSystemDirectoryEntry)
  const nestedFiles = await Promise.all(children.map((child) => readDroppedEntry(child, directoryPath)))
  return nestedFiles.flat()
}

function readDroppedFile(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => {
    entry.file(resolve, reject)
  })
}

function readDroppedDirectory(entry: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = entry.createReader()
  const entries: FileSystemEntry[] = []

  return new Promise((resolve, reject) => {
    const readNextBatch = () => {
      reader.readEntries((batch) => {
        if (batch.length === 0) {
          resolve(entries)
          return
        }
        entries.push(...batch)
        readNextBatch()
      }, reject)
    }
    readNextBatch()
  })
}

function getFilePath(file: File) {
  return file.webkitRelativePath || file.name
}

export function validateProjectUploadFiles(files: File[]) {
  if (files.length > MAX_PROJECT_UPLOAD_FILES) {
    return `最多上传 ${MAX_PROJECT_UPLOAD_FILES} 个文件，当前已选择 ${files.length} 个文件`
  }
  const oversized = files.filter((file) => file.size > MAX_PROJECT_UPLOAD_FILE_SIZE)
  if (oversized.length > 0) {
    const visible = oversized
      .slice(0, 3)
      .map((file) => `${getFilePath(file)}（${formatProjectUploadSize(file.size)}）`)
      .join("、")
    const suffix = oversized.length > 3 ? ` 等 ${oversized.length} 个文件` : ""
    return `单文件最大 500 MB，${visible}${suffix} 已超限`
  }
  return ""
}

export function buildUploadAddError(error: string) {
  return `本次新增失败：${error}。已忽略本次新增文件，可继续用当前已选择文件创建。`
}

export function waitForUploadParsingPaint() {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, 50)
  })
}

export function buildUploadedFileEntries(files: File[]): UploadedFileEntry[] {
  const folders = new Map<string, UploadedFileEntry>()
  const standaloneFiles: UploadedFileEntry[] = []

  files.forEach((file, index) => {
    const path = getFilePath(file)
    const parts = path.split("/").filter(Boolean)

    if (parts.length > 1) {
      const folderName = parts[0]
      const folder = folders.get(folderName) ?? {
        key: `folder:${folderName}`,
        type: "folder",
        name: `${folderName}/`,
        fileCount: 0,
        size: 0,
        indices: [],
      }
      folder.fileCount += 1
      folder.size += file.size
      folder.indices.push(index)
      folders.set(folderName, folder)
      return
    }

    standaloneFiles.push({
      key: `file:${path}:${file.size}:${index}`,
      type: "file",
      name: path,
      fileCount: 1,
      size: file.size,
      indices: [index],
    })
  })

  return [...folders.values(), ...standaloneFiles]
}
