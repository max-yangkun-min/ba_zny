import { useRuntimeFeaturesStore } from "@/agent"
import { copyToClipboard } from "@/lib/utils"
import { Button } from "@blade-hq/ui/components/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { Input } from "@blade-hq/ui/components/input"
import { Textarea } from "@blade-hq/ui/components/textarea"
import { useMutation, useQuery } from "@tanstack/react-query"
import { Copy, RefreshCw } from "lucide-react"
import { useEffect, useId, useState, type ReactNode } from "react"
import { toast } from "sonner"
import { getRechargeConfig, notifyRecharge } from "./recharge-api"
import {
  clearPendingRechargeReference,
  loadPendingRechargeReference,
  rotatePendingRechargeReference,
} from "./recharge-reference"

export function RechargeDialog({ userId, onClose }: { userId: string; onClose: () => void }) {
  const idPrefix = useId()
  const [reference, setReference] = useState(() => loadPendingRechargeReference(userId))
  const [amount, setAmount] = useState("")
  const [payer, setPayer] = useState("")
  const [note, setNote] = useState("")
  const config = useQuery({
    queryKey: ["recharge-config", userId],
    queryFn: getRechargeConfig,
    gcTime: 0,
    retry: false,
  })
  useEffect(() => {
    if (config.data?.available === false) {
      useRuntimeFeaturesStore.getState().setFeatures({ rechargeAvailable: false })
    }
  }, [config.data])

  const notice = useMutation({
    mutationFn: notifyRecharge,
    onSuccess: ({ message }) => {
      clearPendingRechargeReference(userId)
      toast.success(message)
      onClose()
    },
  })
  const validAmount = /^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(amount) && Number(amount) >= 0.01 && Number(amount) <= 10_000_000
  const settings = config.data
  const amountId = `${idPrefix}-amount`
  const payerId = `${idPrefix}-payer`
  const noteId = `${idPrefix}-note`

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <div className="space-y-1">
          <DialogTitle>余额充值</DialogTitle>
          <DialogDescription>对公转账</DialogDescription>
        </div>
        {config.isPending && <output className="block text-sm">正在读取收款信息…</output>}
        {config.isError && (
          <div className="space-y-2">
            <p role="alert">收款信息暂时无法读取</p>
            <Button variant="outline" onClick={() => void config.refetch()}>重试</Button>
          </div>
        )}
        {settings?.available === false && <output className="block text-sm">暂未开放对公转账充值</output>}
        {settings?.available && (
          <>
            <dl className="divide-y rounded-lg border px-3">
              <CopyRow label="收款户名" value={settings.account_name} />
              <CopyRow label="开户行" value={settings.bank_name} />
              <CopyRow label="银行账号" value={settings.bank_account} />
              <CopyRow
                label="对账附言"
                value={reference}
                extraAction={(
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label="更换对账附言"
                    title="发起新一笔转账时可更换附言"
                    onClick={() => setReference(rotatePendingRechargeReference(userId))}
                  >
                    <RefreshCw aria-hidden="true" />
                  </Button>
                )}
              />
            </dl>
            <div className="space-y-1 text-sm text-muted-foreground">
              <p>转账时请在网银附言或备注中填写对账附言，便于快速核对入账。</p>
              {settings.instructions && <p className="whitespace-pre-wrap break-words">{settings.instructions}</p>}
            </div>
            <form className="space-y-3" onSubmit={(event) => {
              event.preventDefault()
              if (!validAmount || !payer.trim() || notice.isPending) return
              notice.mutate({ amount, payer_name: payer.trim(), reference_code: reference, note })
            }}>
              <div className="space-y-1 text-sm">
                <label htmlFor={amountId} className="block">转账金额（元）</label>
                <Input id={amountId} type="number" inputMode="decimal" min="0.01" max="10000000" step="0.01"
                  required value={amount} onChange={(event) => setAmount(event.target.value)} />
              </div>
              <div className="space-y-1 text-sm">
                <label htmlFor={payerId} className="block">付款方户名</label>
                <Input id={payerId} required maxLength={100} value={payer} onChange={(event) => setPayer(event.target.value)} />
              </div>
              <div className="space-y-1 text-sm">
                <label htmlFor={noteId} className="block">备注或联系方式（选填）</label>
                <Textarea id={noteId} rows={2} maxLength={300} value={note} onChange={(event) => setNote(event.target.value)} />
              </div>
              {notice.error && <p role="alert" className="text-sm text-destructive">{notice.error.message}</p>}
              <Button type="submit" className="w-full" disabled={!validAmount || !payer.trim() || notice.isPending}>
                {notice.isPending ? "正在通知…" : "我已完成转账，通知管理员"}
              </Button>
            </form>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function CopyRow({ label, value, extraAction }: { label: string; value: string; extraAction?: ReactNode }) {
  return (
    <div className="flex items-center gap-3 py-1.5 text-sm">
      <dt className="w-16 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 flex-1 break-words font-medium">{value}</dd>
      <div className="flex shrink-0 items-center">
        {extraAction}
        <Button type="button" variant="ghost" size="icon" aria-label={`复制${label}`} onClick={async () => {
          if (await copyToClipboard(value)) toast.success("已复制")
          else toast.error("复制失败，请手动复制")
        }}><Copy aria-hidden="true" /></Button>
      </div>
    </div>
  )
}
