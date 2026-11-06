import type {ConnectorPushSetting} from '@blade-hq/agent-client';

export function pushFrequencyTiming(item:ConnectorPushSetting,state?:string,now=Date.now()) {
  if(item.value==='off') return '已设为不推送，继续接收和保存，恢复后不补推。';
  if(state==='paused') return item.value==='realtime' ? '推送已暂停，恢复后按实时档推送。' : '推送已暂停，恢复后再按设置汇总。';
  if(state==='not_bound') return '尚未接入助手消息，请前往连接器管理。';
  if(state==='unverified') return item.value==='realtime' ? '连接状态待核验，暂不能确认推送状态。' : '连接状态待核验，暂不能确认预计下一次汇总时间。';
  if(item.value==='realtime') return '收到即推送。';
  if(item.next_push_at===null) return '';
  if(item.next_push_at<=now) return '预计下一次汇总时间已过，将在后续检查时尝试推送。';
  return `预计下一次汇总时间：${new Date(item.next_push_at).toLocaleString('zh-CN',{hour12:false})}。实际推送取决于授权、连接和服务状态。`;
}
