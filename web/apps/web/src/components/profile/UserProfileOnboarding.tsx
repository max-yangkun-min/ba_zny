import { userProfileApi, type UserProfile } from "@/agent"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2 } from "lucide-react"
import { type ReactNode, useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import { Button } from "@blade-hq/ui/composites/button"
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
  // 失败提示在 effect 里按回调更新通知，回调要稳定；react-query 的 refetch 本身是稳定引用。
  const { refetch } = profileQuery
  const retryProfile = useCallback(() => void refetch(), [refetch])

  if (profileQuery.isPending) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background px-6 text-sm text-muted-foreground">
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
          onRetry={retryProfile}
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

const PROFILE_LOAD_FAILURE_TOAST_ID = "user-profile-load-failure"

/**
 * 资料读取失败时的提示：不挡住主应用，右上角常驻一条带「重试」的通知，
 * 读取成功（本组件卸载）时收起。重试中同一条通知改成「正在重试…」，不叠加新通知。
 */
function ProfileLoadFailureNotice({
  retrying,
  onRetry,
}: {
  retrying: boolean
  onRetry: () => void
}) {
  // 通知是 sonner 在组件树外维护的，只能在 effect 里同步显示与收起。
  useEffect(() => {
    toast("暂时无法读取“我的资料”，不影响继续使用。", {
      id: PROFILE_LOAD_FAILURE_TOAST_ID,
      duration: Number.POSITIVE_INFINITY,
      // 原来的浮条关不掉；这条提示是失败时唯一的重试入口，关掉了就再也找不回来。
      dismissible: false,
      closeButton: false,
      action: {
        label: retrying ? "正在重试…" : "重试",
        onClick: (event) => {
          // 阻止 sonner 点完动作就收起：重试失败时这条提示还要留着。
          event.preventDefault()
          if (!retrying) onRetry()
        },
      },
    })
  }, [retrying, onRetry])
  useEffect(() => () => void toast.dismiss(PROFILE_LOAD_FAILURE_TOAST_ID), [])
  return null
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
        className="flex h-[min(620px,calc(100dvh-1rem))] w-full max-w-3xl flex-col overflow-hidden rounded-2xl bg-background p-0 sm:h-[min(620px,calc(100dvh-2rem))]"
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
              className="mt-5 rounded-lg border border-current px-3 py-2 text-sm text-destructive"
            >
              {error}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-col-reverse gap-2 border-t border-border bg-card px-5 py-4 sm:flex-row sm:justify-end sm:px-8">
          <Button
            type="button"
            onClick={() => {
              setError(null)
              skipMutation.mutate()
            }}
            disabled={submitting}
            className="min-h-10 rounded-lg px-4 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
          >
            {skipMutation.isPending ? "正在处理..." : "稍后再说"}
          </Button>
          <Button
            type="submit"
            disabled={submitting}
            className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-primary px-5 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {saveMutation.isPending ? <Loader2 size={14} className="animate-spin" /> : null}
            保存并开始使用
          </Button>
        </div>
      </form>
      </DialogContent>
    </Dialog>
  )
}
