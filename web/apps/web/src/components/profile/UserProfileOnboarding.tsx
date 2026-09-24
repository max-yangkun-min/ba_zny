import { userProfileApi, type UserProfile } from "@/agent"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, RefreshCw } from "lucide-react"
import { type ReactNode, useState } from "react"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import {
  createUserProfileFormValue,
  serializeUserProfileForm,
  UserProfileForm,
} from "./UserProfileForm"
import { profileActionError, userProfileQueryKey, userProfileQueryOptions } from "./user-profile-query"

export function UserProfileGate({
  userId,
  productName,
  children,
}: {
  userId: string
  productName: string
  children: ReactNode
}) {
  const profileQuery = useQuery(userProfileQueryOptions(userId))

  if (profileQuery.isPending) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[hsl(var(--background))] px-6 text-sm text-[hsl(var(--muted-foreground))]">
        正在准备你的工作区...
      </div>
    )
  }

  if (profileQuery.isError || !profileQuery.data) {
    return (
      <>
        {children}
        <ProfileLoadFailureNotice
          retrying={profileQuery.isFetching}
          onRetry={() => void profileQuery.refetch()}
        />
      </>
    )
  }

  if (profileQuery.data.onboarding_handled) {
    return children
  }

  return (
    <>
      <div inert aria-hidden="true">
        {children}
      </div>
      <UserProfileOnboarding
        userId={userId}
        profile={profileQuery.data}
        productName={productName}
      />
    </>
  )
}

function ProfileLoadFailureNotice({
  retrying,
  onRetry,
}: {
  retrying: boolean
  onRetry: () => void
}) {
  return (
    <output
      className="fixed inset-x-3 bottom-3 z-[70] mx-auto flex max-w-lg items-center justify-between gap-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] px-4 py-3 text-sm text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)] sm:inset-x-auto sm:right-4"
    >
      <span className="leading-5">暂时无法读取“我的资料”，不影响继续使用。</span>
      <button
        type="button"
        onClick={onRetry}
        disabled={retrying}
        className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-2.5 py-1.5 text-xs font-medium transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
      >
        <RefreshCw size={12} className={retrying ? "animate-spin" : ""} />
        重试
      </button>
    </output>
  )
}

function UserProfileOnboarding({
  userId,
  profile,
  productName,
}: {
  userId: string
  profile: UserProfile
  productName: string
}) {
  const queryClient = useQueryClient()
  const [formValue, setFormValue] = useState(() => createUserProfileFormValue(profile))
  const [error, setError] = useState<string | null>(null)
  const queryKey = userProfileQueryKey(userId)

  const saveMutation = useMutation({
    mutationFn: () => userProfileApi.saveUserProfile(serializeUserProfileForm(formValue)),
    onSuccess: (savedProfile) => {
      setError(null)
      queryClient.setQueryData(queryKey, savedProfile)
    },
    onError: () => setError(profileActionError("资料保存失败")),
  })

  const skipMutation = useMutation({
    mutationFn: userProfileApi.skipUserProfile,
    onSuccess: (savedProfile) => {
      setError(null)
      queryClient.setQueryData(queryKey, savedProfile)
    },
    onError: () => setError(profileActionError("暂时无法跳过")),
  })

  const submitting = saveMutation.isPending || skipMutation.isPending

  return (
    <Dialog open>
      <DialogContent
        showCloseButton={false}
        className="flex h-[min(620px,calc(100dvh-1rem))] w-full max-w-3xl flex-col overflow-hidden rounded-2xl bg-[hsl(var(--background))] p-0 sm:h-[min(620px,calc(100dvh-2rem))]"
      >
      <DialogTitle className="sr-only">完善我的资料</DialogTitle>
      <form
        aria-label="完善我的资料"
        className="flex h-full flex-col overflow-hidden"
        onSubmit={(event) => {
          event.preventDefault()
          setError(null)
          saveMutation.mutate()
        }}
      >
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 [scrollbar-gutter:stable] sm:px-8 sm:py-6">
          <UserProfileForm
            value={formValue}
            onChange={setFormValue}
            productName={productName}
            disabled={submitting}
          />
          {error ? (
            <p
              role="alert"
              className="mt-5 rounded-lg border border-[hsl(var(--destructive))/0.25] bg-[hsl(var(--destructive))/0.08] px-3 py-2 text-sm text-[hsl(var(--destructive))]"
            >
              {error}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-col-reverse gap-2 border-t border-[hsl(var(--border))] bg-[hsl(var(--card))] px-5 py-4 sm:flex-row sm:justify-end sm:px-8">
          <button
            type="button"
            onClick={() => {
              setError(null)
              skipMutation.mutate()
            }}
            disabled={submitting}
            className="min-h-10 rounded-lg px-4 text-sm text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:opacity-50"
          >
            {skipMutation.isPending ? "正在处理..." : "稍后再说"}
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-[hsl(var(--primary))] px-5 text-sm font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {saveMutation.isPending ? <Loader2 size={14} className="animate-spin" /> : null}
            保存并开始使用
          </button>
        </div>
      </form>
      </DialogContent>
    </Dialog>
  )
}
