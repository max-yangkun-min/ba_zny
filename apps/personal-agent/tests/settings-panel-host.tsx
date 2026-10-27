import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SettingsPanel } from '../web/SettingsPanel';

/** Host adapter exercised by the shared React runner without adding PA test dependencies. */
export function SettingsPanelTestHost() {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } }));
  return <QueryClientProvider client={client}><SettingsPanel accountId="owner" accountName="测试账号" onError={() => {}} onLogout={() => {}} onReset={() => {}} resetBusy={false} logoutBusy={false} /></QueryClientProvider>;
}
