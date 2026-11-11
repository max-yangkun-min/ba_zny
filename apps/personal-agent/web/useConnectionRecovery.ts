import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';

/** Browsers and mobile hosts share the same identity and snapshot recovery. */
export function useConnectionRecovery() {
  const client = useQueryClient();
  const [offline, setOffline] = useState(!navigator.onLine);
  useEffect(() => {
    const recover = () => {
      setOffline(!navigator.onLine);
      if (!navigator.onLine || document.visibilityState === 'hidden') return;
      void client.invalidateQueries({ predicate: query =>
        query.state.status === 'error' || ['profile', 'snapshot', 'artifacts', 'workDetail', 'taskProgress'].includes(String(query.queryKey[0])),
      });
    };
    const disconnected = () => setOffline(true);
    const unauthorized = () => {
      void client.cancelQueries();
      client.removeQueries({ predicate: query => query.queryKey[0] !== 'profile' });
      client.setQueryData(['profile'], { user: null });
    };
    const switched = (event:StorageEvent) => { if (event.key === 'pa.account-switch') window.location.reload(); };
    window.addEventListener('storage',switched);
    window.addEventListener('online', recover);
    window.addEventListener('offline', disconnected);
    window.addEventListener('pa:resume', recover);
    window.addEventListener('pa:unauthorized', unauthorized);
    document.addEventListener('visibilitychange', recover);
    return () => {
      window.removeEventListener('storage',switched);
      window.removeEventListener('online', recover);
      window.removeEventListener('offline', disconnected);
      window.removeEventListener('pa:resume', recover);
      window.removeEventListener('pa:unauthorized', unauthorized);
      document.removeEventListener('visibilitychange', recover);
    };
  }, [client]);
  return offline;
}
