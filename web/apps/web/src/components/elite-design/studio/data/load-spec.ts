import { apiFetchResponse } from '@/agent'
import type { ProductSpec } from '@/components/elite-design/studio/spec/schema'

const SPEC_DIR = 'product-spec'
const SPEC_PATH = `${SPEC_DIR}/spec.json`
const ASSET_REF_RE = /(["'])\.\.\/assets\/([^"']+)\1/g
const STYLESHEET_RE = /<link\b([^>]*\brel=(["'])stylesheet\2[^>]*)>/gi
const SCRIPT_RE = /<script\b([^>]*\bsrc=(["'])\.\.\/assets\/([^"']+)\2[^>]*)>\s*<\/script>/gi

// 把智能体产出的（可能不完整的）JSON 补齐成安全的 ProductSpec，避免渲染崩溃。
// 与 SOURCE agent/spec-loader.ts 的 normalizeSpec 保持一致。
export function normalizeSpec(raw: unknown): ProductSpec | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Partial<ProductSpec>
  if (!Array.isArray(s.screens) || s.screens.length === 0) return null
  return {
    meta: {
      name: s.meta?.name ?? '未命名产品',
      oneLiner: s.meta?.oneLiner ?? '',
      targetUser: s.meta?.targetUser ?? '',
    },
    concerns: s.concerns ?? [],
    modules: s.modules ?? [],
    screens: s.screens,
    dataModel: {
      entities: s.dataModel?.entities ?? [],
      relations: s.dataModel?.relations ?? [],
    },
    algorithms: s.algorithms ?? [],
    assumptions: s.assumptions ?? [],
    moduleTour: s.moduleTour ?? [],
    userStories: s.userStories ?? [],
    style: {
      accent: s.style?.accent ?? '#4a57c4',
      radius: s.style?.radius ?? '14px',
      density: s.style?.density ?? 'cozy',
      fontScale: s.style?.fontScale ?? 1,
    },
    css: s.css ?? '',
  }
}

async function readSessionFile(
  sessionId: string,
  path: string,
  cache: Map<string, Promise<string | null>>,
  signal?: AbortSignal,
): Promise<string | null> {
  const normalized = path.replace(/^\/+/, '')
  const cached = cache.get(normalized)
  if (cached) return cached
  const promise = apiFetchResponse(`/api/sessions/${sessionId}/files/${normalized}`, {
    expectOk: false,
    signal,
  })
    .then((res) => (res.ok ? res.text() : null))
    .catch(() => null)
  cache.set(normalized, promise)
  return promise
}

function escapeScriptBody(source: string): string {
  return source.replace(/<\/script/gi, '<\\/script')
}

function svgDataUri(source: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`
}

function getAttr(markup: string, name: string): string | null {
  const re = new RegExp(`\\b${name}=([\"'])(.*?)\\1`, 'i')
  return re.exec(markup)?.[2] ?? null
}

async function hydrateHtmlAssets(
  sessionId: string,
  html: string,
  cache: Map<string, Promise<string | null>>,
  signal?: AbortSignal,
): Promise<string> {
  let next = html

  const stylesheetMatches = Array.from(next.matchAll(STYLESHEET_RE))
  for (const match of stylesheetMatches) {
    const href = getAttr(match[1], 'href')
    if (!href?.startsWith('../assets/')) continue
    const css = await readSessionFile(
      sessionId,
      `${SPEC_DIR}/assets/${href.slice('../assets/'.length)}`,
      cache,
      signal,
    )
    if (css != null) next = next.replace(match[0], `<style>\n${css}\n</style>`)
  }

  const scriptMatches = Array.from(next.matchAll(SCRIPT_RE))
  for (const match of scriptMatches) {
    const js = await readSessionFile(sessionId, `${SPEC_DIR}/assets/${match[3]}`, cache, signal)
    if (js != null) next = next.replace(match[0], `<script>\n${escapeScriptBody(js)}\n</script>`)
  }

  const assetRefs = Array.from(next.matchAll(ASSET_REF_RE))
  for (const match of assetRefs) {
    const filename = match[2]
    if (!filename.toLowerCase().endsWith('.svg')) continue
    const svg = await readSessionFile(sessionId, `${SPEC_DIR}/assets/${filename}`, cache, signal)
    if (svg != null) next = next.replace(match[0], `${match[1]}${svgDataUri(svg)}${match[1]}`)
  }

  return next
}

const incompleteSpecs = new WeakSet<ProductSpec>()

/** loadSpecFromSession 的结果是否完整：每屏 HTML 与引用的资源都拉到了。 */
export function isSpecComplete(spec: ProductSpec): boolean {
  return !incompleteSpecs.has(spec)
}

// 从会话工作区读取 product-spec/spec.json（若已生成），并把每屏独立的 html 文件内容拉回来填入。
// 所有后端请求都走带 bearer token 的 apiFetchResponse（不能用裸 fetch，否则会丢 token）。
export async function loadSpecFromSession(
  sessionId: string,
  signal?: AbortSignal,
): Promise<ProductSpec | null> {
  try {
    const sid = encodeURIComponent(sessionId)
    const res = await apiFetchResponse(`/api/sessions/${sid}/files/${SPEC_PATH}`, {
      expectOk: false,
      signal,
    })
    if (!res.ok) return null
    const json = JSON.parse(await res.text()) as unknown
    const spec = normalizeSpec(json)
    if (!spec) return null
    // 原型 html 与 spec.json 分离：把每屏的独立 html 文件内容拉回来
    const assetCache = new Map<string, Promise<string | null>>()
    await Promise.all(
      spec.screens.map(async (s) => {
        if (!s.file || s.html) return
        const r = await apiFetchResponse(`/api/sessions/${sid}/files/${SPEC_DIR}/${s.file}`, {
          expectOk: false,
          signal,
        }).catch(() => null)
        if (r?.ok) s.html = await hydrateHtmlAssets(sid, await r.text(), assetCache, signal)
      }),
    )
    // 屏幕/资源请求的 catch 会把中止当成“内容缺失”返回，导致这里拿到的是一个
    // 非空但残缺的 spec。中止后必须整体判为失败轮返回 null，否则调用方会把残缺
    // 快照当成一次成功更新去渲染、甚至判为稳定（issue #2151 review）。
    if (signal?.aborted) return null
    // 有屏幕 HTML 或引用资源没拉到（瞬时失败或文件缺失）：结果照常返回渲染，但记为残缺，
    // 调用方据此有限次重试（见 spec-loader.ts）。
    const assets = await Promise.all(assetCache.values())
    if (spec.screens.some((s) => s.file && !s.html) || assets.some((content) => content === null)) {
      incompleteSpecs.add(spec)
    }
    return spec
  } catch {
    return null
  }
}
