import type { BizRole } from "@/agent"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"

type BizRoleSelectDialogProps = {
  roles: BizRole[]
  onSelect: (bizRoleId: string) => void
  onClose: () => void
}

export function BizRoleSelectDialog({ roles, onSelect, onClose }: BizRoleSelectDialogProps) {
  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose()
      }}
    >
      <DialogContent className="w-full max-w-md gap-0 p-0">
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-4 py-3">
          <DialogTitle className="text-sm font-semibold text-[hsl(var(--foreground))]">
            选择业务角色
          </DialogTitle>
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
      </DialogContent>
    </Dialog>
  )
}
