import { useEffect, useMemo, useRef } from 'react'
import type { RefObject } from 'react'
import type { Screen, StyleTokens } from '@/components/elite-design/studio/spec/schema'
import { renderTemplate } from '@/components/elite-design/studio/spec/template'
import prototypeCss from '@/components/elite-design/studio/render/prototype.css?raw'

interface Props {
  screen: Screen
  state: Record<string, unknown>
  style: StyleTokens
  css?: string
  stageRef: RefObject<HTMLIFrameElement | null>
  onAnchorClick?: (anchorId: string) => void
  onGoto?: (screenId: string) => void
  onKey?: (e: KeyboardEvent) => void
}

const isFullDoc = (html: string) => /<!doctype|<html[\s>]/i.test(html)

// 关键：srcdoc 文档里 #/相对 URL 默认按“父页面地址”解析，点一个 <a href="#..."> 会把整个外层
// 应用加载进 iframe（递归灾难）。对策两件：
//  1) <base href="about:srcdoc">：让 # 锚点在【本文档内】跳转，于是 CSS :target 弹层/锚点正常工作、
//     且绝不会加载外层页面；
//  2) 守卫脚本：放行纯 # 链接（同文档，含 :target 弹层），拦掉其它一切会让本 frame 导航的链接
//     （相对文件、http、外链）与表单提交；只 preventDefault 导航本身，不阻止元素上的 onclick。
const HEAD_INJECT = `<base href="about:srcdoc"><script>(function(){document.addEventListener('click',function(e){var t=e.target;var a=t&&t.closest?t.closest('a[href]'):null;if(!a)return;var h=a.getAttribute('href')||'';if(h.charAt(0)==='#')return;e.preventDefault();},true);document.addEventListener('submit',function(e){e.preventDefault();},true);})();</script>`

function injectGuard(fullDoc: string): string {
  if (/<head[^>]*>/i.test(fullDoc)) return fullDoc.replace(/<head[^>]*>/i, (m) => m + HEAD_INJECT)
  if (/<body[^>]*>/i.test(fullDoc)) return fullDoc.replace(/<body[^>]*>/i, (m) => m + HEAD_INJECT)
  return HEAD_INJECT + fullDoc
}

function buildDoc(screen: Screen, state: Record<string, unknown>, style: StyleTokens, css?: string): string {
  const html = screen.html ?? ''
  if (isFullDoc(html)) return injectGuard(html)
  const rendered = renderTemplate(html, state)
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">${HEAD_INJECT}<style>
:root{--pt-accent:${style.accent};--pt-radius:${style.radius}}
html,body{height:100%;margin:0}
${prototypeCss}
${css ?? ''}
</style></head><body><div class="pt-stage" style="--pt-accent:${style.accent};font-size:${14 * style.fontScale}px">${rendered}</div></body></html>`
}

export function PrototypeStage({ screen, state, style, css, stageRef, onAnchorClick, onGoto, onKey }: Props) {
  const doc = useMemo(() => buildDoc(screen, state, style, css), [screen, state, style, css])
  const localRef = useRef<HTMLIFrameElement | null>(null)

  useEffect(() => {
    const iframe = localRef.current
    if (!iframe || !onKey) return
    const listener = onKey as EventListener
    const attach = () => iframe.contentDocument?.addEventListener('keydown', listener)
    const detach = () => iframe.contentDocument?.removeEventListener('keydown', listener)
    iframe.addEventListener('load', attach)
    attach()
    return () => {
      iframe.removeEventListener('load', attach)
      detach()
    }
  }, [onKey])

  useEffect(() => {
    const iframe = localRef.current
    if (!iframe || (!onAnchorClick && !onGoto)) return
    const attach = () => {
      const cdoc = iframe.contentDocument
      if (!cdoc) return
      const handler = (e: Event) => {
        const t = e.target as HTMLElement | null
        const g = t?.closest?.('[data-goto]')
        if (g && onGoto) {
          onGoto(g.getAttribute('data-goto')!)
          return
        }
        const el = t?.closest?.('[data-anchor]')
        if (el && onAnchorClick) onAnchorClick(el.getAttribute('data-anchor')!)
      }
      cdoc.addEventListener('click', handler)
    }
    iframe.addEventListener('load', attach)
    attach()
    return () => iframe.removeEventListener('load', attach)
  }, [onAnchorClick, onGoto])

  return (
    <iframe
      className="pt-iframe pt-fade"
      title={screen.name}
      srcDoc={doc}
      ref={(el) => {
        localRef.current = el
        stageRef.current = el
      }}
    />
  )
}
