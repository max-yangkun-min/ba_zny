import type { ConnectorAuthorization, ConnectorPermission } from "@blade-hq/agent-client"

export function FeishuPermissionStatus({ permissions, template, expanded = false, hideScopes = false }: {
  expanded?: boolean
  hideScopes?: boolean
  permissions: ConnectorPermission[]
  template?: ConnectorAuthorization["permission_template"]
}) {
  if (!template && !permissions.some(item => item.app_status)) return null
  const listed = template ? permissions.filter(item => item.template) : permissions
  const missingApp = listed.filter(item => item.app_status === "missing")
  const missingUser = listed.filter(item => item.identity === "user" && item.app_status === "granted" && item.user_status === "not_granted")
  const unknown = listed.filter(item => !item.app_status || item.app_status === "unknown")
  return <details open={expanded || undefined} className="rounded-xl border border-[color-mix(in_srgb,currentColor_18%,transparent)] p-4 text-sm">
    <summary className="cursor-pointer">{template ? "飞书官方推荐权限" : "飞书权限状态"} · {missingApp.length} 项应用未开通 · {missingUser.length} 项待本人授权{unknown.length ? ` · ${unknown.length} 项待核验` : ""}</summary>
    <p className="mt-3 text-xs opacity-70">企业决定哪些权限免审、哪些需要审批。应用已开通和本人已授权分别核验；待核验不代表企业拒绝。未开通项目不影响其他已获授权的操作。</p>
    <div className="mt-3 max-h-72 space-y-3 overflow-y-auto">{listed.map(item => <div key={`${item.identity}:${item.scope}`} className="text-xs">
      <p>{item.category_name ? `${item.category_name} · ` : ""}{item.name}</p>
      {!hideScopes && item.name !== item.scope && <p className="break-all opacity-70">{item.scope}</p>}
      <p>{item.app_status === "granted" ? "应用已开通" : item.app_status === "missing" ? "应用未开通，请在飞书确认企业审批或发布要求" : "应用开通情况待核验"}{item.identity === "user" ? item.user_status === "granted" ? "；本人已授权" : "；本人尚未授权" : ""}</p>
    </div>)}</div>
  </details>
}
