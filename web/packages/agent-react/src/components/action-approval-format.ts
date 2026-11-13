import type { ActionApproval, ActionPlace } from '@blade-hq/agent-client'

export const BODY_COLLAPSE_CHARS = 260
export const BODY_COLLAPSE_LINES = 6
export const VISIBLE_SOURCE_LIMIT = 3

const SUMMARY_MAX_CHARS = 100
const DETAIL_MAX_CHARS = 160
const INTERNAL_ID_RE =
  /(?<![A-Za-z0-9])(?:(?:cli|oc|ou|om|on)_[A-Za-z0-9_-]+|[0-9a-f]{24,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![A-Za-z0-9])/gi

const DETAIL_FIELD_LABELS: Record<string, string> = {
  query: '搜索关键词',
  folder: '文件夹',
  mailbox: '邮箱目录',
  repo: '仓库',
  path: '文件路径',
  branch: '分支',
  title: '标题',
  subject: '主题',
  filename: '文件名',
  summary: '摘要',
  limit: '数量上限',
  attachments: '附件',
}

export interface SourceDisplayItem {
  key: string
  label: string
  summary?: string
}

export interface ApprovalCardView {
  title: string
  recipientNameMissing: boolean
  metadataRows: { label: string; value: string }[]
  body: string
  hasBody: boolean
  formattedBody: string
  isLongFormattedBody: boolean
  isLongBody: boolean
  detailRows: { key: string; label: string; value: string }[]
  sourceItems: SourceDisplayItem[]
  elevatedPrompt: boolean
  originPromptText: string
  cleanedError: string
  createdText: string
  expiresText: string
}

const asStr = (v: unknown): string => (typeof v === 'string' ? v : '')

export function stripInternalIds(value: string): string {
  return value.replace(INTERNAL_ID_RE, '').replace(/[（(]\s*[)）]/g, '').replace(/[ \t]{2,}/g, ' ').trim()
}

function truncateText(value: string, maxChars: number): string {
  const chars = Array.from(value.replace(/\s+/g, ' ').trim())
  return chars.length <= maxChars ? chars.join('') : `${chars.slice(0, maxChars).join('').trimEnd()}…`
}

function formatAccount(item: ActionApproval): string {
  const raw = item.call.preview.account?.trim() ?? ''
  if (!raw) return ''
  // A mailbox is executable destination/account data, not a connector ID.
  if (/^[^\s<>]+@[^\s<>]+$/.test(raw)) return raw
  return stripInternalIds(raw) || (/^cli_/i.test(raw) || item.call.preview.title?.includes('飞书') ? '飞书机器人' : '当前已连接账号')
}

function recipientLabel(places: ActionPlace[], rawId: string): string {
  const id = rawId.trim()
  const place =
    places.find(p => p.conversation === id && (p.conversation_name || p.sender_name)) ??
    places.find(p => p.sender === id && (p.sender_name || p.conversation_name)) ??
    places.find(p => p.conversation === id || p.sender === id || p.message === id)
  const rawName =
    place?.conversation === id
      ? place.conversation_name || (place.conversation_type === 'p2p' ? place.sender_name : undefined)
      : place?.sender_name || place?.conversation_name
  const cleanedName = rawName ? stripInternalIds(rawName) : ''
  if (cleanedName) return cleanedName
  if (/^oc_/i.test(id) || place?.conversation_type === 'group') return '飞书群聊'
  if (/^(?:ou|on)_/i.test(id) || place?.conversation_type === 'p2p') return '飞书联系人'
  return '指定接收方'
}

function formatRecipients(places: ActionPlace[], ids: string[] | undefined, labels?: string[]): string {
  return ids?.length ? [...new Set(ids.map((id, index) => id.includes('@') ? id.trim() : stripInternalIds(labels?.[index] ?? '') || recipientLabel(places, id)).filter(Boolean))].join('、') : ''
}

function isMaterialRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v) && ('content' in v || 'message' in v || 'conversation' in v || 'sender' in v))
}

function parseSourceItems(item: ActionApproval): SourceDisplayItem[] {
  const materials = item.call.origin?.materials ?? []
  if (!materials.length) return []
  const places = item.call.origin?.places ?? []
  const targets = new Set([...(item.call.preview.to ?? []), ...(item.call.preview.cc ?? []), ...(item.call.preview.bcc ?? [])].filter(Boolean))
  for (const p of places) {
    if (((p.message && targets.has(p.message)) || (p.sender && targets.has(p.sender))) && p.conversation) targets.add(p.conversation)
  }

  const seen = new Set<string>()
  const sameTarget: SourceDisplayItem[] = []
  const others: SourceDisplayItem[] = []
  let digestCount = 0

  const addRecord = (rec: Record<string, unknown>, idx: number) => {
    const sender = asStr(rec.sender)
    const conversation = asStr(rec.conversation)
    const message = asStr(rec.message)
    const content = asStr(rec.content)
    const dedupeKey = message ? `m:${message}` : `c:${conversation}:${sender}:${content}`
    if (seen.has(dedupeKey)) return
    seen.add(dedupeKey)
    if ([sender, message, content].some(s => s.toLowerCase().includes('superwork_digest'))) {
      digestCount += 1
      return
    }
    const place = places.find(p => (message && p.message === message) || (conversation && p.conversation === conversation) || (sender && p.sender === sender))
    const convName = stripInternalIds(place?.conversation_name || asStr(rec.conversation_name) || asStr(rec.chat_name))
    const senderName = stripInternalIds(place?.sender_name || asStr(rec.sender_name))
    const fallback = /^oc_/i.test(conversation) || place?.conversation_type === 'group' ? '飞书群聊' : /^(?:ou|on)_/i.test(sender) || place?.conversation_type === 'p2p' ? '飞书联系人' : '外部消息'
    const label = convName && senderName && convName !== senderName ? `${convName} / ${senderName}` : convName || senderName || fallback
    const summary = truncateText(stripInternalIds(content), SUMMARY_MAX_CHARS) || '（无文字内容）'
    const matched = (conversation && targets.has(conversation)) || (sender && targets.has(sender)) || (message && targets.has(message)) || (place?.conversation && targets.has(place.conversation))
    ;(matched ? sameTarget : others).push({ key: `${dedupeKey}:${idx}`, label, summary })
  }

  materials.forEach((raw, idx) => {
    const trimmed = asStr(raw).trim()
    if (!trimmed) return
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(isMaterialRecord)) {
        parsed.forEach((entry, i) => addRecord(entry, idx * 1000 + i))
        return
      }
      if (isMaterialRecord(parsed)) {
        addRecord(parsed, idx * 1000)
        return
      }
    } catch { /* Fall back to sanitized bounded plain text when material is not JSON. */ }
    const summary = truncateText(stripInternalIds(trimmed), SUMMARY_MAX_CHARS)
    if (!summary || seen.has(`t:${summary}`)) return
    seen.add(`t:${summary}`)
    others.push({ key: `t:${idx}`, label: '外部资料', summary })
  })

  const result = [...sameTarget, ...others]
  if (digestCount > 0) result.push({ key: 'digest-summary', label: `${digestCount} 条群消息汇总` })
  return result
}

function extractAttachments(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const names = raw.map(e => (typeof e === 'string' ? stripInternalIds(e) : e && typeof e === 'object' ? stripInternalIds(asStr((e as Record<string, unknown>).name) || asStr((e as Record<string, unknown>).filename)) : '')).filter(Boolean)
  return [...new Set(names)]
}

function formatPrimitive(v: unknown): string {
  if (typeof v === 'string') return truncateText(stripInternalIds(v), DETAIL_MAX_CHARS)
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return typeof v === 'boolean' ? (v ? '是' : '否') : ''
}

function extractDetailRows(details: Record<string, unknown> | undefined): { key: string; label: string; value: string }[] {
  if (!details || typeof details !== 'object') return []
  const rows: { key: string; label: string; value: string }[] = []
  const visit = (bag: Record<string, unknown>, depth: number, prefix: string) => {
    for (const [k, v] of Object.entries(bag)) {
      if (v == null) continue
      const norm = k.toLowerCase()
      const rowKey = prefix ? `${prefix}.${k}` : k
      const label = DETAIL_FIELD_LABELS[norm]
      if (!label) {
        if (depth < 1 && typeof v === 'object' && !Array.isArray(v)) visit(v as Record<string, unknown>, 1, rowKey)
        continue
      }
      const val = norm === 'attachments' ? extractAttachments(v).join('、') : Array.isArray(v) ? v.map(formatPrimitive).filter(Boolean).join('、') : formatPrimitive(v)
      if (val) rows.push({ key: rowKey, label, value: val })
    }
  }
  visit(details, 0, '')
  return rows
}

function formatFriendlyTime(timestamp: number, nowMs: number): string {
  const date = new Date(timestamp)
  if (!Number.isFinite(timestamp) || Number.isNaN(date.getTime())) return '未知时间'
  const now = new Date(nowMs)
  const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const diff = Math.round((dayStart(date) - dayStart(now)) / 86_400_000)
  const hm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  if (diff === 0) return `今天 ${hm}`
  if (diff === 1) return `明天 ${hm}`
  if (diff === -1) return `昨天 ${hm}`
  return date.getFullYear() === now.getFullYear() ? `${date.getMonth() + 1}月${date.getDate()}日 ${hm}` : `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${hm}`
}

function isLongText(text: string): boolean {
  return Array.from(text).length > BODY_COLLAPSE_CHARS || text.split(/\r?\n/).length > BODY_COLLAPSE_LINES
}

/** Parse in an inert template, never mounted: no scripts, styles or resource
 * loading. Only text and explicit link/image destinations reach React. */
function formattedBodyText(html: string): string {
  // Server rendering can still expose the full escaped source as text; the
  // browser's inert HTML parser supplies the readable version on the client.
  if (typeof document === 'undefined') return html
  const template = document.createElement('template')
  template.innerHTML = html
  const blocks = new Set(['P','DIV','SECTION','ARTICLE','HEADER','FOOTER','H1','H2','H3','H4','H5','H6','UL','OL','LI','TR','BLOCKQUOTE','PRE','HR'])
  const text = (node: Node): string => {
    if (node.nodeType === 3) return node.nodeValue ?? ''
    if (node.nodeType !== 1) return ''
    const element = node as Element
    const tag = element.tagName.toUpperCase()
    if (['SCRIPT','STYLE','TEMPLATE','HEAD'].includes(tag)) return ''
    if (tag === 'BR') return '\n'
    const content = Array.from(element.childNodes, text).join('')
    if (tag === 'A') {
      const target = element.getAttribute('href') ?? element.getAttribute('xlink:href') ?? ''
      return target ? (content.trim() ? `${content}（${target}）` : target) : content
    }
    if (['IMG','VIDEO','AUDIO','IFRAME','OBJECT','EMBED'].includes(tag)) {
      const target = element.getAttribute('src') ?? element.getAttribute('data') ?? element.getAttribute('poster') ?? ''
      const label = element.getAttribute('alt') || (tag === 'IMG' ? '图片' : '嵌入内容')
      return `${label}${target ? `（${target}）` : ''}${content}`
    }
    return blocks.has(tag) ? `\n${content}\n` : ['TD','TH'].includes(tag) ? `${content}\t` : content
  }
  return Array.from(template.content.childNodes, text).join('').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function buildApprovalCardView(item: ActionApproval, nowMs = Date.now()): ApprovalCardView {
  const { preview, origin } = item.call
  const places = origin?.places ?? []
  const body = preview.body ?? ''
  const hasBody = body.trim().length > 0
  const formatted = formattedBodyText(asStr(preview.details?.html))
  const normalize = (text: string) => text.replace(/\s+/g, ' ').trim()
  const formattedBody = normalize(formatted) === normalize(body) ? '' : formatted
  const attachments = hasBody ? extractAttachments(preview.details?.attachments) : []
  const pairs: [string, string][] = [
    ['使用账号', formatAccount(item)],
    ['收件人', formatRecipients(places, preview.to, preview.to_labels)],
    ['抄送', formatRecipients(places, preview.cc)],
    ['密送', formatRecipients(places, preview.bcc)],
    ['主题', stripInternalIds(preview.subject ?? '')],
    ['附件', attachments.join('、')],
  ]
  const originExternal = Boolean(origin?.external)
  const originPrivate = Boolean(origin?.private)
  return {
    title: stripInternalIds(preview.title ?? '') || '外部操作确认',
    recipientNameMissing: Boolean(preview.to?.some((id, index) => !id.includes('@') && !stripInternalIds(preview.to_labels?.[index] ?? ''))),
    metadataRows: pairs.filter(([, value]) => Boolean(value)).map(([label, value]) => ({ label, value })),
    body,
    hasBody,
    isLongBody: hasBody && isLongText(body),
    formattedBody,
    isLongFormattedBody: isLongText(formattedBody),
    detailRows: hasBody ? [] : extractDetailRows(preview.details),
    sourceItems: parseSourceItems(item),
    elevatedPrompt: originExternal || originPrivate,
    originPromptText: `${originExternal ? '外部资料发起，尚未由本人授权' : '该操作的使用规则要求确认'}${originPrivate ? '；上下文可能包含私人资料' : ''}`,
    cleanedError: item.error ? stripInternalIds(item.error) || '执行未完成，请核对最新状态。' : '',
    createdText: formatFriendlyTime(item.created_at, nowMs),
    expiresText: formatFriendlyTime(item.expires_at, nowMs),
  }
}
