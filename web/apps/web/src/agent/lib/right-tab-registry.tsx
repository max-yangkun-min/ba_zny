import type { PackProfile, ProfileComponent } from "@blade-hq/agent-client"
import { NAV_TAB_ICONS } from "@/lib/nav-tabs"
import { lazy, type ComponentType } from "react"
import { usePackProfileStore } from "../stores/pack-profile-store"

export interface RightTabContext {
  sessionId?: string | null
  isAppDev: boolean
  hasPlan: boolean
  hasSkillTest: boolean
  hasExtraTabs: boolean
  hasBrowserMirror: boolean
  hasPhonePreview: boolean
  agentUsedBrowser: boolean
  agentBrowserActive: boolean
  showBoard: boolean
}
// Definitions keep imports lazy, including browser and file preview renderers.
export const rightTabRegistry = [
  { id: "right.plan", tab: "situation", title: "规划", available: (c: RightTabContext) => c.hasPlan,
    load: () => import("@/components/layout/right-panel/PlanPanel").then((m) => ({ default: m.PlanPanel })) },
  { id: "right.outline", tab: "outline", title: "脉络", available: (c: RightTabContext) => Boolean(c.sessionId),
    load: () => import("@/components/layout/MessageOutlinePanel").then((m) => ({ default: m.MessageOutlinePanel })) },
  { id: "right.files", tab: "files", title: "文件", available: (c: RightTabContext) => Boolean(c.sessionId),
    load: () => import("@/components/layout/FilePreviewTab").then((m) => ({ default: m.FilePreviewTab })) },
  { id: "right.preview", tab: "preview", title: "预览", available: (c: RightTabContext) => !c.sessionId && !c.hasExtraTabs,
    load: () => import("@/components/preview/PreviewPanel").then((m) => ({ default: m.PreviewPanel })) },
  { id: "right.browser", tab: "browser", title: "浏览器", available: (c: RightTabContext) => Boolean(c.sessionId) && c.hasBrowserMirror && (!c.isAppDev || c.agentUsedBrowser),
    load: () => import("@/components/browser/BrowserMirror").then((m) => ({ default: m.BrowserMirror })) },
  { id: "right.phone", tab: "phone", title: "手机", available: (c: RightTabContext) => Boolean(c.sessionId) && c.hasPhonePreview && !c.isAppDev,
    load: () => import("@/components/phone/PhoneMirror").then((m) => ({ default: m.PhoneMirror })) },
  { id: "right.skill-test", tab: "skill-test", title: "测试 SKILL", available: (c: RightTabContext) => c.hasSkillTest,
    load: () => import("@/components/layout/SkillTestPanel").then((m) => ({ default: m.SkillTestPanel })) },
  { id: "right.vibe-preview", tab: "vibe-preview", title: "预览", available: (c: RightTabContext) => c.isAppDev,
    load: () => import("@/components/layout/AppDevPreviewPanel").then((m) => ({ default: m.AppDevPreviewPanel })) },
  { id: "right.vibe-board", tab: "vibe-board", title: "看板（任务进度）", available: (c: RightTabContext) => c.showBoard,
    load: () => import("@/components/layout/AppDevBoardPanel").then((m) => ({ default: m.AppDevBoardPanel })) },
]
export const workspaceRightTabLabels = {
  board: "任务进度",
  git: "版本记录",
}

export const rightTabViews = Object.fromEntries(rightTabRegistry.map((entry) => [entry.tab,
  // Renderers have different props; the shell supplies each renderer's own props.
  lazy(entry.load as () => Promise<{ default: ComponentType<Record<string, unknown>> }>),
]))
export function isPackRightTab(component: ProfileComponent): boolean {
  return component.kind === "iframe" && Boolean(component.pack)
}
export function rightComponentId(tab: string): string {
  if (tab === "plan") return "right.plan"
  if (tab === "code") return "right.files"
  return rightTabRegistry.find((entry) => entry.tab === tab)?.id ?? `right.${tab}`
}
export function hasRightTab(tab: string, profile: PackProfile | null): boolean {
  const id = rightComponentId(tab)
  // preview is the shared store signal for files in a session.
  return Boolean(profile?.regions.right?.some((c) => c.id === id || (isPackRightTab(c) && c.id === tab) || tab === "preview" && c.id === "right.files"))
}
export function canRevealRightTab(tab: string): boolean {
  // Editor-local tabs belong to fixed workbenches, outside composable regions.
  if (["text-editor", "visualization", "structure", "resource", "graph", "solution-test", "solution-editor"].includes(tab)) return true
  return hasRightTab(tab, usePackProfileStore.getState().profile)
}
export function availableRightTabs(context: RightTabContext, extra: { id: string; label: string }[] = [], profile: PackProfile | null = usePackProfileStore.getState().profile): [string, string][] {
  return (profile?.regions.right ?? []).flatMap((component): [string, string][] => {
    if (isPackRightTab(component)) return [[component.id, component.title]]
    const def = rightTabRegistry.find((entry) => entry.id === component.id)
    if (def?.available(context)) {
      const title = def.tab === "files" ? (context.isAppDev ? "代码" : def.title)
        : component.title_override ? component.title
        : def.tab === "browser" && context.isAppDev && context.agentBrowserActive ? "AI 正在使用电脑" : component.title
      return [[def.tab, title]]
    }
    const host = extra.find((entry) => rightComponentId(entry.id) === component.id)
    return host ? [[host.id, component.title_override ? component.title : host.label]] : []
  })
}

export function rightTabPresentation(profile: PackProfile | null, tab: string) {
  const id = rightComponentId(tab)
  const component = id === "right.files" ? undefined : profile?.regions.right?.find((entry) => entry.id === id || (entry.id === tab && isPackRightTab(entry)))
  return {
    label: component && (component.title_override || isPackRightTab(component)) ? component.title : undefined,
    icon: NAV_TAB_ICONS[component?.icon ?? ""],
  }
}
