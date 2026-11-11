import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from '../web/App';

/** Keep PA dependencies and types inside PA when using the shared React runner. */
export function createResetRecoveryHost() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, queryFn: async () => null }, mutations: { retry: false } } });
  return { client, Host: () => <QueryClientProvider client={client}><App /></QueryClientProvider> };
}
