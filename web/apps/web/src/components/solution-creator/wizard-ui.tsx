import type { ReactNode } from "react"
import { ArrowLeft, ArrowRight, Loader2 } from "lucide-react"

export function WizardStepLayout({
  title,
  description,
  children,
  footer,
}: {
  title: string
  description?: string
  children: ReactNode
  footer?: ReactNode
}) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
      <header className="shrink-0 border-b border-[hsl(var(--border))] px-8 py-5">
        <h2 className="text-lg font-semibold tracking-tight text-[hsl(var(--foreground))]">{title}</h2>
        {description ? (
          <p className="mt-1 max-w-2xl text-sm leading-relaxed text-[hsl(var(--muted-foreground))]">
            {description}
          </p>
        ) : null}
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl px-8 py-6">{children}</div>
      </div>
      {footer}
    </div>
  )
}

export function WizardFooter({
  onBack,
  backLabel = "上一步",
  showBack = true,
  primaryLabel = "下一步",
  onPrimary,
  primaryDisabled,
  primaryLoading,
  secondary,
  message,
}: {
  onBack?: () => void
  backLabel?: string
  showBack?: boolean
  primaryLabel?: string
  onPrimary?: () => void
  primaryDisabled?: boolean
  primaryLoading?: boolean
  secondary?: ReactNode
  message?: ReactNode
}) {
  return (
    <footer className="shrink-0 border-t border-[hsl(var(--border))] bg-[hsl(var(--background))] px-8 py-4">
      <div className="mx-auto flex w-full max-w-3xl items-center justify-between gap-3">
        {showBack && onBack ? (
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          >
            <ArrowLeft size={16} />
            {backLabel}
          </button>
        ) : (
          <div />
        )}
        <div className="flex items-center gap-3">
          {message}
          {secondary}
          {onPrimary ? (
            <button
              type="button"
              onClick={onPrimary}
              disabled={primaryDisabled || primaryLoading}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[hsl(var(--primary))] px-5 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] shadow-sm transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {primaryLoading ? <Loader2 size={16} className="animate-spin" /> : null}
              {primaryLoading ? "保存中..." : primaryLabel}
              {!primaryLoading ? <ArrowRight size={16} /> : null}
            </button>
          ) : null}
        </div>
      </div>
    </footer>
  )
}

export function FormField({
  label,
  required,
  error,
  hint,
  children,
}: {
  label: string
  required?: boolean
  error?: string
  hint?: string
  children: ReactNode
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-baseline gap-2">
        <span className="text-sm font-medium text-[hsl(var(--foreground))]">{label}</span>
        {required ? <span className="text-xs text-red-400">必填</span> : null}
        {hint ? <span className="text-xs text-[hsl(var(--muted-foreground))]">{hint}</span> : null}
      </div>
      {children}
      {error ? <p className="text-xs text-red-400">{error}</p> : null}
    </div>
  )
}

export function inputClassName(extra = "") {
  return `w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2.5 text-sm outline-none transition-colors placeholder:text-[hsl(var(--muted-foreground))] focus:border-[hsl(var(--ring))] focus:ring-2 focus:ring-[hsl(var(--ring)/15] ${extra}`.trim()
}

export function textareaClassName(extra = "") {
  return `${inputClassName()} resize-none leading-relaxed ${extra}`.trim()
}
