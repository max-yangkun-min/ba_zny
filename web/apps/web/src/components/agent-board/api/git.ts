import { apiFetchResponse } from "@/agent"
import { AGENT_BOARD_API } from "./base"
import type { GitBranches, GitCommitDetail, GitFileDiff, GitLogPage, GitStatus } from "./types"

export const GIT_LOG_PAGE_SIZE = 100

// git 接口失败时把服务端原文（多半是 JSON detail）抛出去，由 formatGitError 解析展示。
async function gitRequest(path: string, init?: RequestInit): Promise<Response> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/${path}`, init)
  if (!resp.ok) throw new Error(await resp.text())
  return resp
}

async function gitJson<T>(path: string): Promise<T> {
  return (await (await gitRequest(path)).json()) as T
}

function postJson(body?: unknown): RequestInit {
  return {
    method: "POST",
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  }
}

export function fetchGitStatus(projectId: string): Promise<GitStatus> {
  return gitJson(`${projectId}/git/status`)
}

export async function initProjectGit(projectId: string): Promise<void> {
  await gitRequest(`${projectId}/git/init`, postJson())
}

export function fetchGitLog(projectId: string, cursor: number, head: string | null): Promise<GitLogPage> {
  const headParam = head ? `&head=${head}` : ""
  return gitJson(`${projectId}/git/log?cursor=${cursor}&limit=${GIT_LOG_PAGE_SIZE}${headParam}`)
}

export function fetchGitCommit(projectId: string, sha: string): Promise<GitCommitDetail> {
  return gitJson(`${projectId}/git/commits/${sha}`)
}

export function fetchGitCommitFileDiff(projectId: string, sha: string, path: string): Promise<GitFileDiff> {
  return gitJson(`${projectId}/git/commits/${sha}/diff?path=${encodeURIComponent(path)}`)
}

export function fetchGitWorkingFileDiff(projectId: string, path: string): Promise<GitFileDiff> {
  return gitJson(`${projectId}/git/diff?path=${encodeURIComponent(path)}`)
}

export async function stageAllGitChanges(projectId: string): Promise<void> {
  await gitRequest(`${projectId}/git/stage`, postJson())
}

export async function stageGitFile(projectId: string, path: string): Promise<void> {
  await gitRequest(`${projectId}/git/stage-file`, postJson({ path }))
}

export async function commitAndPushGit(projectId: string, message: string): Promise<void> {
  await gitRequest(`${projectId}/git/commit-push`, postJson({ message }))
}

export function fetchGitBranches(projectId: string): Promise<GitBranches> {
  return gitJson(`${projectId}/git/branches`)
}

export async function checkoutGitBranch(projectId: string, branch: string): Promise<void> {
  await gitRequest(`${projectId}/git/checkout`, postJson({ branch }))
}

export function formatGitError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  try {
    const parsed = JSON.parse(message) as { detail?: string }
    return parsed.detail || message
  } catch {
    return message
  }
}
