// 极简模板引擎：把屏幕 html 里的 {{binding}} 按 mockState 渲染。
// 支持：{{ path }}、{{#each list}}...{{/each}}（内含 this / @index）、{{#if path}}...{{else}}...{{/if}}
// 纯前端、无依赖。故意保持小而可读——它只服务假数据演示。

type Ctx = Record<string, unknown>

interface TextNode { kind: 'text'; value: string }
interface VarNode { kind: 'var'; path: string }
interface EachNode { kind: 'each'; path: string; body: Node[] }
interface IfNode { kind: 'if'; path: string; body: Node[]; elseBody: Node[] }
type Node = TextNode | VarNode | EachNode | IfNode

const TAG = /\{\{\s*([#/]?)\s*([^}]*?)\s*\}\}/g

function tokenize(src: string): Array<{ t: 'text' | 'tag'; v: string; kind?: string; expr?: string }> {
  const out: Array<{ t: 'text' | 'tag'; v: string; kind?: string; expr?: string }> = []
  let last = 0
  let m: RegExpExecArray | null
  TAG.lastIndex = 0
  while ((m = TAG.exec(src))) {
    if (m.index > last) out.push({ t: 'text', v: src.slice(last, m.index) })
    const sigil = m[1]
    const inner = m[2]
    if (sigil === '#') {
      const [kw, ...rest] = inner.split(/\s+/)
      out.push({ t: 'tag', v: inner, kind: `#${kw}`, expr: rest.join(' ') })
    } else if (sigil === '/') {
      out.push({ t: 'tag', v: inner, kind: `/${inner.split(/\s+/)[0]}` })
    } else if (inner === 'else') {
      out.push({ t: 'tag', v: inner, kind: 'else' })
    } else {
      out.push({ t: 'tag', v: inner, kind: 'var', expr: inner })
    }
    last = m.index + m[0].length
  }
  if (last < src.length) out.push({ t: 'text', v: src.slice(last) })
  return out
}

function parse(tokens: ReturnType<typeof tokenize>, start = 0, stop?: string): { nodes: Node[]; end: number } {
  const nodes: Node[] = []
  let i = start
  while (i < tokens.length) {
    const tk = tokens[i]
    if (tk.t === 'text') {
      nodes.push({ kind: 'text', value: tk.v })
      i++
      continue
    }
    if (tk.kind === stop || tk.kind === 'else') return { nodes, end: i }
    if (tk.kind === 'var') {
      nodes.push({ kind: 'var', path: tk.expr! })
      i++
    } else if (tk.kind === '#each') {
      const inner = parse(tokens, i + 1, '/each')
      nodes.push({ kind: 'each', path: tk.expr!, body: inner.nodes })
      i = inner.end + 1
    } else if (tk.kind === '#if') {
      const thenPart = parse(tokens, i + 1, '/if')
      let elseBody: Node[] = []
      let end = thenPart.end
      if (tokens[thenPart.end]?.kind === 'else') {
        const elsePart = parse(tokens, thenPart.end + 1, '/if')
        elseBody = elsePart.nodes
        end = elsePart.end
      }
      nodes.push({ kind: 'if', path: tk.expr!, body: thenPart.nodes, elseBody })
      i = end + 1
    } else {
      i++ // 未知/闭合标签，跳过
    }
  }
  return { nodes, end: i }
}

export function lookup(ctx: Ctx, path: string): unknown {
  if (path === 'this') return ctx['this'] ?? ctx
  let cur: unknown = ctx
  for (const key of path.split('.')) {
    if (key === 'this') {
      cur = (ctx['this'] ?? ctx)
      continue
    }
    if (cur == null) return undefined
    cur = (cur as Record<string, unknown>)[key]
  }
  return cur
}

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function render(nodes: Node[], ctx: Ctx): string {
  let out = ''
  for (const n of nodes) {
    if (n.kind === 'text') out += n.value
    else if (n.kind === 'var') {
      if (n.path === '@index') { out += String(ctx['@index'] ?? ''); continue }
      const v = lookup(ctx, n.path)
      out += v == null ? '' : escapeHtml(String(v))
    } else if (n.kind === 'each') {
      const list = lookup(ctx, n.path)
      if (Array.isArray(list)) {
        list.forEach((item, idx) => {
          const childCtx: Ctx = { ...ctx, this: item, '@index': idx }
          if (item && typeof item === 'object') Object.assign(childCtx, item)
          out += render(n.body, childCtx)
        })
      }
    } else if (n.kind === 'if') {
      const v = lookup(ctx, n.path)
      const truthy = Array.isArray(v) ? v.length > 0 : Boolean(v)
      out += render(truthy ? n.body : n.elseBody, ctx)
    }
  }
  return out
}

const cache = new Map<string, Node[]>()

export function renderTemplate(html: string, state: Ctx): string {
  let nodes = cache.get(html)
  if (!nodes) {
    nodes = parse(tokenize(html)).nodes
    cache.set(html, nodes)
  }
  return render(nodes, { ...state })
}
