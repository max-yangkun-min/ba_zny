import type { BizRole } from "@/agent"
import { X } from "lucide-react"

type BizRoleSelectDialogProps = {
  roles: BizRole[]
  onSelect: (bizRoleId: string) => void
  onClose: () => void
}

export function BizRoleSelectDialog({ roles, onSelect, onClose }: BizRoleSelectDialogProps) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 px-4">
      <div
        // biome-ignore lint/a11y/useSemanticElements: use an app-styled modal surface instead of native dialog for consistent shell behavior.
        role="dialog"
        aria-modal="true"
        aria-labelledby="biz-role-dialog-title"
        className="w-full max-w-md rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] shadow-[var(--swf-shadow-overlay)]"
      >
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-4 py-3">
          <h2 id="biz-role-dialog-title" className="text-sm font-semibold text-[hsl(var(--foreground))]">
            选择业务角色
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            title="关闭"
          >
            <X size={16} />
          </button>
        </div>
        <div className="space-y-2 p-3">
          {roles.map((role) => (
            <button
              key={role.id}
              type="button"
              onClick={() => onSelect(role.id)}
              className="w-full rounded-md border border-[hsl(var(--border))] px-3 py-2 text-left hover:border-[hsl(var(--ring))] hover:bg-[hsl(var(--accent))]"
            >
              <span className="block text-sm font-medium text-[hsl(var(--foreground))]">
                {role.name}
              </span>
              {role.description ? (
                <span className="mt-1 block text-xs text-[hsl(var(--muted-foreground))]">
                  {role.description}
                </span>
              ) : null}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
