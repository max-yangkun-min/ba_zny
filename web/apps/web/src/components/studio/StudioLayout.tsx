import { useState, type ReactNode } from "react"
import { useLocation } from "wouter"

const studioTabs = [
  { key: "skills", label: "技能", href: "/studio/skills" },
  { key: "tools", label: "工具", href: "/studio/tools" },
  { key: "scenes", label: "场景", href: "/studio/scenes" },
  { key: "databases", label: "数据库", href: "/studio/databases" },
  { key: "knowledge", label: "知识库", href: "/studio/knowledge" },
  { key: "agents", label: "智能体", href: "/studio/agents" },
  { key: "env", label: "环境变量", href: "/studio/env" },
]

const orgOptions = ["daily", "production", "staging"]

type StudioLayoutProps = {
  children: ReactNode
}

export function StudioLayout({ children }: StudioLayoutProps) {
  const [location, setLocation] = useLocation()
  const [selectedOrg, setSelectedOrg] = useState("daily")

  const isActiveTab = (href: string) =>
    location === href || location.startsWith(`${href}/`)

  return (
    <div className="studio min-h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <header className="flex h-14 items-center border-b border-white/10 bg-[#0c0f14] px-5 text-sm">
        <div className="flex flex-shrink-0 items-center gap-3">
          <div className="text-lg font-semibold tracking-wide text-white">
            BladeAI Studio
          </div>
          <div className="relative">
            <select
              value={selectedOrg}
              onChange={(event) => {
                setSelectedOrg(event.target.value)
              }}
              className="h-8 rounded-md border border-white/15 bg-[#141a22] px-3 pr-8 text-sm text-[hsl(var(--foreground))] outline-none appearance-none transition hover:bg-[#1a212b] focus:bg-[#1a212b] focus:ring-1 focus:ring-[hsl(var(--studio-primary))]"
            >
              {orgOptions.map((org) => (
                <option key={org} value={org} className="bg-[#141a22] text-white">
                  {org}
                </option>
              ))}
            </select>
            <svg
              viewBox="0 0 20 20"
              aria-hidden="true"
              className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-white/70"
            >
              <path
                fill="none"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="1.8"
                d="m5 7.5 5 5 5-5"
              />
            </svg>
          </div>
        </div>

        <nav className="mx-auto flex items-center gap-1">
          {studioTabs.map((tab) => {
            const active = isActiveTab(tab.href)
            return (
              <button
                key={tab.key}
                type="button"
                onClick={() => {
                  setLocation(tab.href)
                }}
                className={`h-10 rounded-md px-3 text-sm transition-colors ${
                  active
                    ? "border border-[hsl(var(--studio-primary))]/35 bg-[hsl(var(--studio-accent))] font-medium text-[hsl(var(--studio-primary))]"
                    : "text-[hsl(var(--muted-foreground))] hover:bg-white/5 hover:text-[hsl(var(--studio-primary))]"
                }`}
              >
                {tab.label}
              </button>
              )
          })}
        </nav>

        <div className="ml-auto flex-shrink-0 text-xs text-[hsl(var(--muted-foreground))]">
          用户：——
        </div>
      </header>

      <main>{children}</main>
    </div>
  )
}
