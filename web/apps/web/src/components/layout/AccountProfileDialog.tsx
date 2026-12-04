import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { useEffect, useState } from "react"
import { getAccountProfile, type AccountProfile } from "@/agent/api/auth"

export function AccountProfileDialog({
  displayName,
  username,
  onClose,
}: {
  displayName: string
  username: string
  onClose: () => void
}) {
  const [profile, setProfile] = useState<AccountProfile>({})
  useEffect(() => {
    const controller = new AbortController()
    void getAccountProfile(controller.signal).then((result) => {
      if (!controller.signal.aborted) setProfile(result)
    }).catch(() => {
      // The existing account details stay available when the identity service is down.
    })
    return () => controller.abort()
  }, [])

  const details = [
    ["姓名", displayName],
    ["用户名", username],
    ["部门", profile.affiliation],
    ["职位", profile.title],
    ["手机号", profile.phone],
    ["邮箱", profile.email],
  ].filter(([, value]) => value)

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="max-w-sm">
        <DialogTitle>我的资料</DialogTitle>
        <DialogDescription className="sr-only">查看当前账号资料</DialogDescription>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-3 text-sm">
          {details.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="break-words">{value}</dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  )
}
