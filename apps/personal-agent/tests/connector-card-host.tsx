import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConnectorAuthorizationCard } from '../web/ConnectorAuthorizationCard';
import { Connectors } from '../web/Connectors';

/** 由共享组件测试实际加载 PA 宿主，避免把 PA 服务端类型引入 SDK 产物。 */
export function ConnectorCardTestHost({ name, label }: {name:string;label:string}) {
 const [client]=useState(()=>new QueryClient({defaultOptions:{queries:{retry:false,gcTime:0},mutations:{retry:false}}}));
 return <QueryClientProvider client={client}><ConnectorAuthorizationCard messageId="mail-card-message" card={{name,label,completed:false}} /></QueryClientProvider>;
}

export function ConnectorSettingsTestHost({ name }: {name:string}) {
 const [client]=useState(()=>new QueryClient({defaultOptions:{queries:{retry:false,gcTime:0},mutations:{retry:false}}}));
 return <QueryClientProvider client={client}><Connectors initialConnectorName={name} /></QueryClientProvider>;
}
