import { createContext, useContext, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Switch } from '@blade-hq/ui/components/switch';
import { api } from './api';

const DeveloperModeContext = createContext({
  enabled: false, loading: true, saving: false, error: '',
  setEnabled: (_enabled: boolean) => {},
});

export function DeveloperModeProvider({ accountId, children }: { accountId: string; children: ReactNode }) {
  const client = useQueryClient();
  const queryKey = ['uiPreferences', accountId];
  const preferences = useQuery({ queryKey, queryFn: () => api.uiPreferences.query() });
  const save = useMutation({
    mutationFn: (enabled: boolean) => api.setDeveloperMode.mutate({ enabled }),
    onSuccess: value => client.setQueryData(queryKey, value),
  });
  return <DeveloperModeContext.Provider value={{
    enabled: preferences.data?.developerMode === true,
    loading: preferences.isPending, saving: save.isPending,
    error: save.error?.message ?? (preferences.error ? '设置读取失败，请重新打开设置后重试' : ''),
    setEnabled: enabled => save.mutate(enabled),
  }}>{children}</DeveloperModeContext.Provider>;
}

/** All developer entry points share the current account's server preference. */
export function useDeveloperMode() { return useContext(DeveloperModeContext); }

export function DeveloperModeSettings() {
  const mode = useDeveloperMode();
  return <section aria-label="开发者模式" className="model-settings">
    <h3 className="settings-group-title">开发者模式</h3>
    <div className="settings-surface flex items-center justify-between gap-4">
      <label htmlFor="developer-mode">显示 Webhook、原始对话链接和外部推送记录，供开发和排查使用</label>
      <Switch className="developer-mode-switch" id="developer-mode" aria-label="开发者模式" checked={mode.enabled} disabled={mode.loading || mode.saving} onCheckedChange={mode.setEnabled} />
    </div>
    {mode.error && <p className="error" role="alert">{mode.error}</p>}
  </section>;
}
