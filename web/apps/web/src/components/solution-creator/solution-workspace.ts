import { apiFetchResponse } from "@/agent"

export const TEMPLATE_SOLUTION_ROOT = "example-solution"
export const DEFAULT_SOLUTION_ROOT = TEMPLATE_SOLUTION_ROOT

export const SOLUTION_BRIDGE_EVENT = "blade:solution-creator-bridge"

interface WorkspaceEntry {
  name: string
  is_dir: boolean
}

export function joinSolutionPath(root: string, relative: string): string {
  const normalized = relative.replace(/^\/+/, "")
  return root ? `${root}/${normalized}` : normalized
}

export function isSolutionRelatedPath(path: unknown): boolean {
  if (typeof path !== "string" || !path.trim()) return false
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "")
  // Strip sandbox prefix if present (e.g. /root/example-solution/...)
  const stripped = normalized.replace(/^\/root\//, "").replace(/^\/home\/[^/]+\//, "")
  return (
    // solution.yaml at root or any depth
    /(^|\/)[^/]*\/solution\.yaml$/.test(stripped) ||
    // roles/ or skills/ anywhere in path (handles renamed solutions like my-solution/roles/...)
    /\/roles\//.test(stripped) ||
    /\/skills\//.test(stripped) ||
    /skills_upload/.test(stripped) ||
    // AGENTS.md.j2 or role.yaml at root or any depth
    /(^|\/)[^/]*\/AGENTS\.md\.j2$/.test(stripped) ||
    /(^|\/)[^/]*\/role\.yaml$/.test(stripped) ||
    // Legacy: example-solution as folder name (for backward compatibility)
    stripped === TEMPLATE_SOLUTION_ROOT ||
    stripped.startsWith(`${TEMPLATE_SOLUTION_ROOT}/`)
  )
}

const FETCH_TIMEOUT_MS = 3000

// 后端可达性缓存：连不上时短时间内不再重试
let _backendUnreachable = false
let _backendUnreachableTimer: ReturnType<typeof setTimeout> | null = null

function markBackendUnreachable() {
  _backendUnreachable = true
  if (_backendUnreachableTimer) clearTimeout(_backendUnreachableTimer)
  _backendUnreachableTimer = setTimeout(() => {
    _backendUnreachable = false
  }, 10000) // 10 秒后重试
}

async function fetchWithTimeout(
  url: string,
  options?: RequestInit,
  timeoutMs: number = FETCH_TIMEOUT_MS,
): Promise<Response> {
  // 如果后端已被标记不可达，直接抛错，不发起请求
  if (_backendUnreachable) {
    throw new Error("后端未就绪")
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const resp = await apiFetchResponse(url, {
      ...options,
      signal: controller.signal,
      expectOk: false,
    })
    return resp
  } catch (err) {
    markBackendUnreachable()
    throw err
  } finally {
    clearTimeout(timer)
  }
}

async function hasSolutionYaml(sessionId: string, root: string): Promise<boolean> {
  const path = joinSolutionPath(root, "solution.yaml")
  try {
    const resp = await fetchWithTimeout(
      `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(path)}`,
    )
    return resp.ok
  } catch {
    // 网络错误（后端未就绪等）不视为"没有 YAML"，返回 false 但不抛异常
    return false
  }
}

async function listWorkspaceDirs(sessionId: string): Promise<WorkspaceEntry[]> {
  try {
    const resp = await fetchWithTimeout(
      `/api/sessions/${encodeURIComponent(sessionId)}/ls/${encodeURIComponent(".")}`,
    )
    if (!resp.ok) return []
    const entries = (await resp.json()) as WorkspaceEntry[]
    return entries.filter((entry) => entry.is_dir)
  } catch {
    return []
  }
}

/** 检测当前 Solution 根目录：优先检查 hint → example-solution → 工作区根 → 其他含 solution.yaml 的目录 */
export async function detectSolutionRoot(
  sessionId: string,
  hintRoot?: string | null,
): Promise<string | null> {
  try {
    // 1. 如果有 hint，先检查 hint 对应的目录（用户可能已经重命名）
    if (hintRoot && hintRoot !== TEMPLATE_SOLUTION_ROOT) {
      if (await hasSolutionYaml(sessionId, hintRoot)) {
        return hintRoot
      }
    }

    // 2. 检查模板目录
    if (await hasSolutionYaml(sessionId, TEMPLATE_SOLUTION_ROOT)) {
      return TEMPLATE_SOLUTION_ROOT
    }

    // 3. 检查工作区根目录
    if (await hasSolutionYaml(sessionId, "")) {
      return ""
    }

    // 4. 遍历工作区子目录
    for (const entry of await listWorkspaceDirs(sessionId)) {
      if (entry.name === TEMPLATE_SOLUTION_ROOT) continue
      // 跳过 hint（已经在第1步检查过）
      if (hintRoot && entry.name === hintRoot) continue
      if (await hasSolutionYaml(sessionId, entry.name)) {
        return entry.name
      }
    }

    return null
  } catch {
    // 网络错误时返回 null，由调用方处理
    return null
  }
}

/** 用于保存时的默认目录（模板尚未重命名时） */
export async function resolveSolutionRootForSave(sessionId: string): Promise<string> {
  const detected = await detectSolutionRoot(sessionId)
  return detected ?? DEFAULT_SOLUTION_ROOT
}

/** 将 example-solution 重命名为用户确定的 solution id */
export async function renameSolutionRoot(
  sessionId: string,
  fromRoot: string,
  toRoot: string,
): Promise<string> {
  if (!fromRoot || fromRoot === toRoot) return toRoot

  const resp = await apiFetchResponse(
    `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(fromRoot)}/rename`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_name: toRoot }),
      expectOk: false,
    },
  )
  if (!resp.ok) {
    const payload = (await resp.json().catch(() => null)) as { detail?: string } | null
    throw new Error(payload?.detail || `文件夹重命名失败 (${resp.status})`)
  }

  const result = (await resp.json()) as { path?: string }
  const renamed = (result.path ?? toRoot).replace(/\\/g, "/").replace(/^\.\//, "")
  return renamed.split("/").filter(Boolean).pop() ?? toRoot
}

export async function ensureSolutionRootForSave(
  sessionId: string,
  currentRoot: string,
  targetId: string,
): Promise<string> {
  const normalizedId = targetId.trim()
  if (!normalizedId || normalizedId === TEMPLATE_SOLUTION_ROOT) {
    return currentRoot || DEFAULT_SOLUTION_ROOT
  }

  if (currentRoot && currentRoot !== TEMPLATE_SOLUTION_ROOT && currentRoot === normalizedId) {
    return currentRoot
  }

  if (await hasSolutionYaml(sessionId, normalizedId)) {
    return normalizedId
  }

  if (currentRoot === TEMPLATE_SOLUTION_ROOT || !currentRoot) {
    if (await hasSolutionYaml(sessionId, TEMPLATE_SOLUTION_ROOT)) {
      return renameSolutionRoot(sessionId, TEMPLATE_SOLUTION_ROOT, normalizedId)
    }
  }

  return normalizedId
}

/** 检查后端是否可达（轻量级健康检查，3s 超时） */
export async function isServerReachable(): Promise<boolean> {
  try {
    const resp = await fetchWithTimeout("/api/health")
    return resp.ok
  } catch {
    return false
  }
}

export function formatSolutionRootLabel(root: string | null): string {
  if (!root) return "工作区根目录"
  return root
}

export function dispatchSolutionBridge(detail: {
  sessionId: string
  action: string
  payload?: Record<string, unknown>
}) {
  window.dispatchEvent(new CustomEvent(SOLUTION_BRIDGE_EVENT, { detail }))
}
