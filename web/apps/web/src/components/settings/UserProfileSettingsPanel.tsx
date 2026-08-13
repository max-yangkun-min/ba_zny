import { userProfileApi, type UserProfile } from "@/agent"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, RefreshCw, Trash2 } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import {
  createUserProfileFormValue,
  serializeUserProfileForm,
  UserProfileForm,
  type UserProfileFormValue,
} from "@/components/profile/UserProfileForm"
import {
  profileActionError,
  userProfileQueryKey,
} from "@/components/profile/user-profile-query"

export function UserProfileSettingsPanel({ userId }: { userId: string }) {
  const queryClient = useQueryClient()
  const queryKey = userProfileQueryKey(userId)
  const profileQuery = useQuery({
    queryKey,
    queryFn: userProfileApi.getUserProfile,
    staleTime: 30_000,
  })
  const [formValue, setFormValue] = useState<UserProfileFormValue | null>(() =>
    profileQuery.data ? createUserProfileFormValue(profileQuery.data) : null,
  )
  const formDirtyRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)

  useEffect(() => {
    if (profileQuery.data && !formDirtyRef.current) {
      setFormValue(createUserProfileFormValue(profileQuery.data))
    }
  }, [profileQuery.data])

  const applySavedProfile = (profile: UserProfile, message: string) => {
    queryClient.setQueryData(queryKey, profile)
    formDirtyRef.current = false
    setFormValue(createUserProfileFormValue(profile))
    setError(null)
    setSuccess(message)
  }

  const saveMutation = useMutation({
    mutationFn: () => {
      if (!formValue) throw new Error("profile form is not ready")
      return userProfileApi.saveUserProfile(serializeUserProfileForm(formValue))
    },
    onSuccess: (profile) => applySavedProfile(profile, "资料已保存"),
    onError: () => {
      setSuccess(null)
      setError(profileActionError("资料保存失败"))
    },
  })

  const clearMutation = useMutation({
    mutationFn: userProfileApi.clearUserProfile,
    onSuccess: (profile) => {
      setClearConfirmOpen(false)
      applySavedProfile(profile, "资料已清除")
    },
    onError: () => {
      setClearConfirmOpen(false)
      setSuccess(null)
      setError(profileActionError("资料清除失败"))
    },
  })

  if (profileQuery.isPending || (!formValue && profileQuery.isFetching)) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
        正在读取资料...
      </div>
    )
  }

  if (profileQuery.isError || !profileQuery.data || !formValue) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-5 text-center">
        <p className="text-sm text-[hsl(var(--foreground))]">暂时无法读取“我的资料”</p>
        <p className="text-xs text-[hsl(var(--muted-foreground))]">请检查网络后重试。</p>
        <button
          type="button"
          onClick={() => void profileQuery.refetch()}
          disabled={profileQuery.isFetching}
          className="inline-flex items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
        >
          <RefreshCw size={12} className={profileQuery.isFetching ? "animate-spin" : ""} />
          重试
        </button>
      </div>
    )
  }

  const busy = saveMutation.isPending || clearMutation.isPending
  const hasProfile =
    profileQuery.data.work_identity.length > 0 ||
    profileQuery.data.primary_goal.length > 0 ||
    Boolean(profileQuery.data.coding_experience) ||
    Boolean(profileQuery.data.result_preference) ||
    profileQuery.data.response_effort !== 5

  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 sm:px-6">
        <UserProfileForm
          value={formValue}
          onChange={(nextValue) => {
            formDirtyRef.current = true
            setFormValue(nextValue)
            setError(null)
            setSuccess(null)
          }}
          disabled={busy}
        />

        <dl className="mt-6 grid gap-2 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-3 text-xs sm:grid-cols-2">
          <div className="flex gap-2">
            <dt className="text-[hsl(var(--muted-foreground))]">首次引导</dt>
            <dd className="text-[hsl(var(--foreground))]">
              {profileQuery.data.onboarding_handled ? "已处理" : "尚未处理"}
            </dd>
          </div>
          <div className="flex gap-2 sm:justify-end">
            <dt className="text-[hsl(var(--muted-foreground))]">最近更新</dt>
            <dd className="text-[hsl(var(--foreground))]">
              {formatUpdatedAt(profileQuery.data.updated_at)}
            </dd>
          </div>
        </dl>

        {error ? (
          <p
            role="alert"
            className="mt-4 rounded-lg border border-[hsl(var(--destructive))/0.25] bg-[hsl(var(--destructive))/0.08] px-3 py-2 text-sm text-[hsl(var(--destructive))]"
          >
            {error}
          </p>
        ) : null}
        {success ? (
          <output
            className="mt-4 block rounded-lg border border-[hsl(var(--primary))/0.25] bg-[hsl(var(--primary))/0.08] px-3 py-2 text-sm text-[hsl(var(--foreground))]"
          >
            {success}
          </output>
        ) : null}
      </div>

      <div className="flex shrink-0 flex-col-reverse gap-2 border-t border-[hsl(var(--border))] px-5 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <button
          type="button"
          onClick={() => setClearConfirmOpen(true)}
          disabled={busy || !hasProfile}
          className="inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md border border-[hsl(var(--destructive))/0.4] px-3 text-xs font-medium text-[hsl(var(--destructive))] transition-colors hover:bg-[hsl(var(--destructive))/0.08] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Trash2 size={13} />
          清除全部资料
        </button>
        <button
          type="button"
          onClick={() => {
            setError(null)
            setSuccess(null)
            saveMutation.mutate()
          }}
          disabled={busy}
          className="inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-4 text-xs font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {saveMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
          保存资料
        </button>
      </div>

      {clearConfirmOpen ? (
        <ProfileClearConfirmDialog
          clearing={clearMutation.isPending}
          onCancel={() => {
            if (!clearMutation.isPending) setClearConfirmOpen(false)
          }}
          onConfirm={() => clearMutation.mutate()}
        />
      ) : null}
    </>
  )
}

function formatUpdatedAt(value: string | null): string {
  if (!value) return "暂无"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return "暂无"
  return date.toLocaleString("zh-CN", { hour12: false })
}

function ProfileClearConfirmDialog({
  clearing,
  onCancel,
  onConfirm,
}: {
  clearing: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-4"
      onClick={onCancel}
      onKeyDown={(event) => {
        if (event.key === "Escape") onCancel()
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="clear-profile-title"
        aria-describedby="clear-profile-description"
        className="w-full max-w-md rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-2xl"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <div className="border-b border-[hsl(var(--border))] px-5 py-4">
          <h3 id="clear-profile-title" className="text-sm font-semibold text-[hsl(var(--foreground))]">
            清除全部资料
          </h3>
        </div>
        <p
          id="clear-profile-description"
          className="px-5 py-4 text-sm leading-6 text-[hsl(var(--foreground))]"
        >
          工作类型、主要工作、代码经验和结果偏好会被清空，回答速度与质量会恢复为 5。首次引导状态不会重置，确定清除吗？
        </p>
        <div className="flex justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-4">
          <button
            type="button"
            onClick={onCancel}
            disabled={clearing}
            className="rounded-md px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={clearing}
            className="inline-flex items-center gap-1.5 rounded-md bg-[hsl(var(--destructive))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--destructive-foreground))] transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {clearing ? <Loader2 size={13} className="animate-spin" /> : null}
            确认清除
          </button>
        </div>
      </div>
    </div>
  )
}
