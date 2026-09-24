import * as React from "react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "#composites/alert-dialog"

export interface ConfirmOptions {
  title: React.ReactNode
  description?: React.ReactNode
  confirmText?: string
  cancelText?: string
  /** 删除、覆盖这类不可撤销的操作：确认按钮用危险色。 */
  destructive?: boolean
}

interface PendingConfirm extends ConfirmOptions {
  resolve: (confirmed: boolean) => void
}

/**
 * 替代原生 `window.confirm()`：`if (!(await confirm({ title }))) return`，调用点仍是一行。
 * 返回的 `dialog` 要渲染在组件树里（位置不限，弹层会挂到弹层根）。
 *
 * 关闭后焦点回到打开前聚焦的元素（Radix FocusScope 的默认行为），Esc 与点「取消」都按取消处理。
 */
export function useConfirmDialog() {
  // 文案与开合分开存：关闭动画期间仍显示刚才的文案，不闪成空白。
  const [options, setOptions] = React.useState<ConfirmOptions | null>(null)
  const [open, setOpen] = React.useState(false)
  const pendingRef = React.useRef<PendingConfirm | null>(null)

  const settle = React.useCallback((confirmed: boolean) => {
    const current = pendingRef.current
    pendingRef.current = null
    setOpen(false)
    current?.resolve(confirmed)
  }, [])

  const confirm = React.useCallback((next: ConfirmOptions) => {
    // 上一个还没答就又来一个：旧的按取消处理，不留悬空的 Promise。
    pendingRef.current?.resolve(false)
    return new Promise<boolean>((resolve) => {
      pendingRef.current = { ...next, resolve }
      setOptions(next)
      setOpen(true)
    })
  }, [])

  React.useEffect(() => () => pendingRef.current?.resolve(false), [])

  const dialog = (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) settle(false)
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{options?.title}</AlertDialogTitle>
          {options?.description ? (
            <AlertDialogDescription>{options.description}</AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{options?.cancelText ?? "取消"}</AlertDialogCancel>
          <AlertDialogAction
            variant={options?.destructive ? "destructive" : "default"}
            onClick={() => settle(true)}
          >
            {options?.confirmText ?? "确定"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )

  return { confirm, dialog }
}
