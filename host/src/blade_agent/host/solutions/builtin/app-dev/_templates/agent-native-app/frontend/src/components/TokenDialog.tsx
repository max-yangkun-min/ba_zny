import { useState } from "react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { getStoredToken, setStoredToken } from "@/lib/token"

interface TokenDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

// 配置 BA 平台访问令牌（PAT）的弹窗。保存到 localStorage 后刷新页面以重新连接。
export function TokenDialog({ open, onOpenChange }: TokenDialogProps) {
  const [value, setValue] = useState(() => getStoredToken())

  function handleSave() {
    setStoredToken(value)
    window.location.reload()
  }

  function handleClear() {
    setStoredToken("")
    window.location.reload()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>配置访问令牌</DialogTitle>
          <DialogDescription>
            连接 Blade Agent 后端需要访问令牌（PAT）。在 BA 平台「设置 → API
            Keys」生成，形如 sk-blade-v2-xxx。令牌仅保存在本浏览器。
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2 py-2">
          <Label htmlFor="ba-token">访问令牌</Label>
          <Input
            id="ba-token"
            type="password"
            placeholder="sk-blade-v2-..."
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleSave()
            }}
          />
        </div>
        <DialogFooter className="sm:justify-between">
          <Button variant="ghost" onClick={handleClear} disabled={!getStoredToken()}>
            清除
          </Button>
          <Button onClick={handleSave} disabled={!value.trim()}>
            保存并连接
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
