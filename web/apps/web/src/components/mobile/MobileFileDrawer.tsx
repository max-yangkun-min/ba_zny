import { FileTree } from "@/agent/components/workspace/FileTree"
import { FolderTree, Monitor, X } from "lucide-react"
import { type ComponentProps, useState } from "react"
import { Dialog as DialogPrimitive } from "radix-ui"

type ListDirFn = NonNullable<ComponentProps<typeof FileTree>["listDir"]>
type BrowseLocation = "workspace" | "home"

interface MobileFileDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string
  listDir?: ListDirFn
  onOpenFile: (path: string, name: string) => void | Promise<void>
}

export function MobileFileDrawer({
  open,
  onOpenChange,
  sessionId,
  listDir,
  onOpenFile,
}: MobileFileDrawerProps) {
  // 工作空间（本会话生成的文件，根 "."）/ 我的文件（跨会话持久文件，根 "/root"），与桌面一致。
  const [browseLocation, setBrowseLocation] = useState<BrowseLocation>("workspace")
  const rootPath = browseLocation === "workspace" ? "." : "/root"

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm transition-opacity duration-(--motion-duration-slow) data-[state=closed]:opacity-0 data-[state=open]:opacity-100" />
        <DialogPrimitive.Content
          className="fixed inset-y-0 right-0 z-50 flex w-[84vw] max-w-[360px] flex-col border-l border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--swf-shadow-overlay)] transition-transform duration-(--motion-duration-slow) data-[state=closed]:translate-x-full data-[state=open]:translate-x-0"
          style={{
            paddingTop: "env(safe-area-inset-top)",
            paddingBottom: "env(safe-area-inset-bottom)",
          }}
        >
          <DialogPrimitive.Title className="sr-only">文件</DialogPrimitive.Title>
          <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-3 py-2">
            <span className="text-sm font-medium text-[hsl(var(--foreground))]">文件</span>
            <DialogPrimitive.Close
              aria-label="关闭"
              className="grid h-11 w-11 place-items-center rounded-lg text-[hsl(var(--muted-foreground))]"
            >
              <X size={18} />
            </DialogPrimitive.Close>
          </div>
          <div className="flex shrink-0 items-center gap-0.5 border-b border-[hsl(var(--border))] p-2">
            <button
              type="button"
              onClick={() => setBrowseLocation("workspace")}
              className={`inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-lg px-2 text-[13px] font-medium transition-colors ${
                browseLocation === "workspace"
                  ? "bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
                  : "text-[hsl(var(--muted-foreground))]"
              }`}
            >
              <FolderTree size={14} />
              工作空间
            </button>
            <button
              type="button"
              onClick={() => setBrowseLocation("home")}
              className={`inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-lg px-2 text-[13px] font-medium transition-colors ${
                browseLocation === "home"
                  ? "bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
                  : "text-[hsl(var(--muted-foreground))]"
              }`}
            >
              <Monitor size={14} />
              我的文件
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
            <FileTree
              key={browseLocation}
              sessionId={sessionId}
              rootPath={rootPath}
              readOnly
              enableEditor={false}
              allowDelete={false}
              onOpenFile={async (path, name) => {
                await onOpenFile(path, name)
              }}
              listDir={listDir}
            />
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
