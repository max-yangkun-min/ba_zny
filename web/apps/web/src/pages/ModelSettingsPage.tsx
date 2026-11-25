import { useQueryClient } from "@tanstack/react-query"
import { ArrowLeft } from "lucide-react"
import { useEffect } from "react"
import { useLocation } from "wouter"

import { ModelConfigPanel } from "@/components/settings/ModelConfigPanel"
import { PERSONAL_MODELS_QUERY_KEY } from "@/components/settings/PersonalModelsPanel"
import { personalModelConfigApi } from "@/components/settings/model-config-api"
import { Button } from "@blade-hq/ui/components/button"

/**
 * Full configuration for one of the user's own model services.
 *
 * This is the same editor the administrator uses. Only the API and the query key
 * differ, so a field added for the administrator appears here without changes.
 * A provider id that does not belong to the caller reads as missing rather than
 * exposing another account's configuration.
 */
export default function ModelSettingsPage({ params }: { params: { providerId?: string } }) {
  const providerId = params.providerId ?? ""
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const queryKey = [...PERSONAL_MODELS_QUERY_KEY, "config", providerId] as const

  // The panel writes through the user API, so the short form's list must refresh
  // when this page saves.
  useEffect(
    () => () => {
      void queryClient.invalidateQueries({ queryKey: [...PERSONAL_MODELS_QUERY_KEY] })
    },
    [queryClient],
  )

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-4">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => navigate("/")}
          aria-label="返回"
        >
          <ArrowLeft size={15} />
          返回
        </Button>
        <h1 className="text-sm font-medium">模型详细配置</h1>
        <span className="ml-auto font-mono text-xs text-muted-foreground">{providerId}</span>
      </header>
      <div className="flex min-h-0 flex-1 flex-col">
        {providerId ? (
          <ModelConfigPanel
            active
            api={personalModelConfigApi}
            queryKey={queryKey}
            initialProviderId={providerId}
            canRunProbe={false}
            showInspector={false}
            allowLastProviderDelete
            // The personal endpoint rejects the platform gateway identity.
            allowedAuthModes={["fixed_key", "none"]}
            onProviderDeleted={(next, deletedProviderId) => {
              // The route names a provider that no longer exists.
              if (
                deletedProviderId === providerId ||
                (next.providers?.length ?? 0) === 0
              ) {
                navigate("/")
              }
            }}
          />
        ) : (
          <p className="p-6 text-sm text-muted-foreground">没有指定要配置的模型服务。</p>
        )}
      </div>
    </div>
  )
}
