/** 上传的文件统一存到工作区 skills_upload 目录下 */

import { apiFetchResponse } from "@/agent"

const SKILLS_UPLOAD_DIR = "skills_upload"

function normalizeSkillFolderName(name: string): string {
  return name
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
}

function inferSkillNameFromFiles(files: File[]): string {
  for (const file of files) {
    const relative = file.webkitRelativePath || file.name
    const parts = relative.split("/").filter(Boolean)
    if (parts.length >= 1) {
      return normalizeSkillFolderName(parts[0]!)
    }
  }
  const first = files[0]
  if (!first) return `skill-${Date.now()}`
  return normalizeSkillFolderName(first.name.replace(/\.(zip|tar|gz)$/i, "")) || `skill-${Date.now()}`
}

/** 上传文件夹到 skills_upload/<skillName>/ */
export async function uploadSkillFolder(
  sessionId: string,
  files: FileList | File[],
  options?: { skillName?: string; onProgress?: (message: string) => void },
): Promise<{ skillName: string; uploaded: string[]; failed: string[] }> {
  const fileArray = Array.from(files)
  if (fileArray.length === 0) {
    throw new Error("未选择任何文件")
  }

  const skillName = normalizeSkillFolderName(options?.skillName || inferSkillNameFromFiles(fileArray))
  if (!skillName) {
    throw new Error("无法识别技能名称")
  }

  const targetDir = `${SKILLS_UPLOAD_DIR}/${skillName}`
  options?.onProgress?.(`正在上传 ${fileArray.length} 个文件到 ${targetDir}...`)

  const formData = new FormData()
  const paths: string[] = []
  for (const file of fileArray) {
    const relative = (file.webkitRelativePath || file.name).replace(/\\/g, "/")
    const parts = relative.split("/").filter(Boolean)
    // 去掉第一层目录名（用户选择的文件夹名），保留内部结构
    const trimmed = parts.length > 1 ? parts.slice(1).join("/") : parts[0] || file.name
    const normalized = trimmed.toLowerCase() === "skill.md" ? "SKILL.md" : trimmed
    const targetPath = `${skillName}/${normalized}`
    formData.append("files", file, normalized)
    paths.push(targetPath)
  }
  formData.append("paths", JSON.stringify(paths))

  const response = await apiFetchResponse(
    `/api/sessions/${encodeURIComponent(sessionId)}/upload/${encodeURIComponent(targetDir)}`,
    {
      method: "POST",
      body: formData,
      expectOk: false,
    },
  )

  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { detail?: string } | null
    throw new Error(payload?.detail || `上传失败 (${response.status})`)
  }

  const result = (await response.json()) as { uploaded: string[]; failed: string[] }
  return { skillName, uploaded: result.uploaded, failed: result.failed }
}

/** 上传 zip 压缩包到 skills_upload/<skillName>/ */
export async function uploadSkillZip(
  sessionId: string,
  file: File,
  options?: { skillName?: string; onProgress?: (message: string) => void },
): Promise<{ skillName: string; extracted: number; target_dir: string }> {
  const skillName = normalizeSkillFolderName(
    options?.skillName || file.name.replace(/\.zip$/i, "") || `skill-${Date.now()}`,
  )
  if (!skillName) {
    throw new Error("无法识别技能名称")
  }

  const targetDir = `${SKILLS_UPLOAD_DIR}/${skillName}`
  options?.onProgress?.("正在上传并解压压缩包...")
  const formData = new FormData()
  formData.append("file", file)
  formData.append("target_dir", targetDir)

  const response = await apiFetchResponse(`/api/sessions/${encodeURIComponent(sessionId)}/extract-zip`, {
    method: "POST",
    body: formData,
    expectOk: false,
  })

  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { detail?: string } | null
    throw new Error(payload?.detail || `解压失败 (${response.status})`)
  }

  const payload = (await response.json()) as { extracted: number; target_dir: string }
  return { skillName, extracted: payload.extracted, target_dir: payload.target_dir }
}

export { inferSkillNameFromFiles, normalizeSkillFolderName }
