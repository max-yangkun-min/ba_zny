import { FileTree } from "@/agent/components/workspace/FileTree"
import { FolderTree, Monitor, X } from "lucide-react"
import { type ComponentProps, useState } from "react"
import { Sheet, SheetClose, SheetContent, SheetTitle } from "@blade-hq/ui/composites/sheet"
import { MOBILE_SHEET_OVERLAY_CLASS } from "./mobile-sheet"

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
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        overlayClassName={MOBILE_SHEET_OVERLAY_CLASS}
        side="right"
        showCloseButton={false}
        className="max-w-[360px] gap-0 border-border bg-card text-base text-foreground shadow-[var(--swf-shadow-overlay)] data-[side=right]:w-[84vw] data-[side=right]:sm:max-w-[360px]"
        style={{
          paddingTop: "env(safe-area-inset-top)",
          paddingBottom: "env(safe-area-inset-bottom)",
        }}
      >
        <SheetTitle className="sr-only">文件</SheetTitle>
        <div className="flex items-center justify-between border-b border-border px-3 py-2">
          <span className="text-sm font-medium text-foreground">文件</span>
          <SheetClose
            aria-label="关闭"
            className="grid h-11 w-11 place-items-center rounded-lg text-muted-foreground"
          >
            <X size={18} />
          </SheetClose>
        </div>
        <div className="flex shrink-0 items-center gap-0.5 border-b border-border p-2">
          <button
            type="button"
            onClick={() => setBrowseLocation("workspace")}
            className={`inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-lg px-2 text-[13px] font-medium transition-colors ${
              browseLocation === "workspace"
                ? "bg-accent text-foreground"
                : "text-muted-foreground"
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
                ? "bg-accent text-foreground"
                : "text-muted-foreground"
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
      </SheetContent>
    </Sheet>
  )
}
