import { execFile } from "node:child_process"
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { promisify } from "node:util"

import { extractRefs } from "./skill-tree.js"
import type { SkillClient } from "./skill-client.js"
import type { DownloadResult } from "./types.js"

const execFileAsync = promisify(execFile)
const MAX_DOWNLOAD_DEPTH = 6

export function sanitizeSkillId(skillId: string): string {
  if (skillId.includes("____")) {
    throw new Error(`Skill ID 不能包含 "____": ${skillId}`)
  }
  return skillId.replaceAll("/", "____")
}

export function unsanitizeSkillId(dirName: string): string {
  return dirName.replaceAll("____", "/")
}

export function skillsDir(sessionDir: string): string {
  return join(sessionDir, ".blade", "skills")
}

export async function downloadSkill(
  skillClient: SkillClient,
  sessionDir: string,
  skillId: string,
): Promise<DownloadResult> {
  const result: DownloadResult = {
    downloaded: [],
    skipped: [],
    failed: [],
  }
  const visited = new Set<string>()

  await mkdir(skillsDir(sessionDir), { recursive: true })
  await downloadRecursive(skillClient, sessionDir, skillId, visited, result, 0)

  return result
}

async function downloadRecursive(
  skillClient: SkillClient,
  sessionDir: string,
  skillId: string,
  visited: Set<string>,
  result: DownloadResult,
  depth: number,
): Promise<void> {
  if (visited.has(skillId)) {
    return
  }
  if (depth > MAX_DOWNLOAD_DEPTH) {
    pushUnique(result.failed, skillId)
    return
  }

  visited.add(skillId)

  const baseDir = skillsDir(sessionDir)
  const canonicalDir = join(baseDir, sanitizeSkillId(skillId))
  const skillMdPath = join(canonicalDir, "SKILL.md")

  if (await fileExists(skillMdPath)) {
    pushUnique(result.skipped, skillId)
    await downloadReferences(skillClient, sessionDir, skillId, skillMdPath, visited, result, depth)
    return
  }

  const tempDir = await mkdtemp(join(baseDir, `.tmp_${sanitizeSkillId(skillId)}_`))
  const archivePath = join(tempDir, "skill.zip")
  const extractDir = join(tempDir, "extract")

  try {
    await mkdir(extractDir, { recursive: true })
    await writeFile(archivePath, Buffer.from(await skillClient.download(skillId)))
    await validateZipEntries(archivePath, extractDir)
    await unzipArchive(archivePath, extractDir)

    const extractedSkillRoot = await findSkillRoot(extractDir)
    if (!extractedSkillRoot) {
      throw new Error(`ZIP 中未找到 SKILL.md: ${skillId}`)
    }

    // 并发下载可能导致目标目录已被另一个下载任务创建，
    // 此时跳过而非覆盖，避免 rename ENOTEMPTY 错误
    if (await fileExists(join(canonicalDir, "SKILL.md"))) {
      pushUnique(result.skipped, skillId)
    } else {
      await rm(canonicalDir, { recursive: true, force: true })
      await rename(extractedSkillRoot, canonicalDir)
      pushUnique(result.downloaded, skillId)
    }

    await downloadReferences(skillClient, sessionDir, skillId, skillMdPath, visited, result, depth)
  } catch {
    pushUnique(result.failed, skillId)
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

async function downloadReferences(
  skillClient: SkillClient,
  sessionDir: string,
  skillId: string,
  skillMdPath: string,
  visited: Set<string>,
  result: DownloadResult,
  depth: number,
): Promise<void> {
  const content = await readFile(skillMdPath, "utf8")
  const namespace = extractNamespace(skillId)
  const refs = extractRefs(stripFrontmatter(content))

  for (const ref of refs) {
    const resolvedSkillId = await resolveReferenceSkillId(skillClient, ref, namespace)
    if (!resolvedSkillId) {
      pushUnique(result.failed, namespace ? `${namespace}${ref}` : ref)
      continue
    }

    await downloadRecursive(skillClient, sessionDir, resolvedSkillId, visited, result, depth + 1)
  }
}

async function resolveReferenceSkillId(
  skillClient: SkillClient,
  reference: string,
  namespace: string,
): Promise<string | undefined> {
  const candidates =
    reference.includes("/") || !namespace ? [reference] : [`${namespace}${reference}`, reference]

  for (const candidate of candidates) {
    try {
      const content = await skillClient.getContent(candidate)
      return content.id
    } catch {
      continue
    }
  }

  return undefined
}

async function validateZipEntries(archivePath: string, targetDir: string): Promise<void> {
  const { stdout } = await execFileAsync("unzip", ["-Z1", archivePath], {
    maxBuffer: 10 * 1024 * 1024,
  })

  for (const rawLine of stdout.split(/\r?\n/)) {
    const entry = rawLine.trim()
    if (!entry) {
      continue
    }
    assertSafeZipEntry(entry, targetDir)
  }
}

function assertSafeZipEntry(entry: string, targetDir: string): void {
  const normalized = entry.replaceAll("\\", "/")
  if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
    throw new Error(`ZIP 条目路径非法: ${entry}`)
  }

  const destination = resolve(targetDir, normalized)
  const rel = relative(targetDir, destination)
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`ZIP 条目越界: ${entry}`)
  }
}

async function unzipArchive(archivePath: string, targetDir: string): Promise<void> {
  await execFileAsync("unzip", ["-oq", archivePath, "-d", targetDir], {
    maxBuffer: 10 * 1024 * 1024,
  })
}

async function findSkillRoot(rootDir: string): Promise<string | undefined> {
  const entries = await readdir(rootDir, { withFileTypes: true })
  for (const entry of entries) {
    const entryPath = join(rootDir, entry.name)
    if (entry.isDirectory()) {
      const nested = await findSkillRoot(entryPath)
      if (nested) {
        return nested
      }
      continue
    }
    if (entry.isFile() && entry.name === "SKILL.md") {
      return dirname(entryPath)
    }
  }

  return undefined
}

function extractNamespace(skillId: string): string {
  const lastSlashIndex = skillId.lastIndexOf("/")
  return lastSlashIndex >= 0 ? skillId.slice(0, lastSlashIndex + 1) : ""
}

function stripFrontmatter(content: string): string {
  const match = content.match(/^\uFEFF?---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?([\s\S]*)$/)
  return match?.[1]?.trim() ?? content.trim()
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

function pushUnique(target: string[], value: string): void {
  if (!target.includes(value)) {
    target.push(value)
  }
}
