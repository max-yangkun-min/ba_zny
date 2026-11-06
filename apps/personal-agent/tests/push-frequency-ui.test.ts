import test from 'node:test';
import assert from 'node:assert/strict';
import type {ConnectorPushSettings} from '@blade-hq/agent-client';
import {pushFrequencyTiming} from '../shared/push-frequency.js';

const settings:ConnectorPushSettings={connection_id:'sw-current',items:[{id:'group_digest',description:'其他群消息说明',default:'30m',value:'2h',options:[{value:'2h',label:'每两小时（服务提供）',interval_seconds:7200},{value:'off',label:'不推送'}],next_push_at:5000}]};
test('timing is an estimate and describes paused, unbound, off, overdue and missing deadlines',()=>{
 const item=settings.items[0];
 assert.match(pushFrequencyTiming(item,'enabled',1000),/预计下一次汇总时间/);
 assert.match(pushFrequencyTiming(item,'enabled',6000),/已过.*后续检查/);
 assert.match(pushFrequencyTiming(item,'paused',1000),/已暂停/);
 assert.match(pushFrequencyTiming(item,'not_bound',1000),/尚未接入/);
 assert.match(pushFrequencyTiming({...item,value:'off',next_push_at:null},'enabled',1000),/恢复后不补推/);
 assert.equal(pushFrequencyTiming({...item,next_push_at:null},'enabled',1000),'');
});

test('realtime has no digest deadline, including paused and unverified connections',()=>{
 const realtime={...settings.items[0],id:'new_mail',value:'realtime'};
 assert.equal(pushFrequencyTiming(realtime,'enabled',1000),'收到即推送。');
 assert.equal(pushFrequencyTiming(realtime,'enabled',6000),'收到即推送。');
 for(const state of ['paused','unverified','not_bound']) assert.doesNotMatch(pushFrequencyTiming(realtime,state,1000),/汇总/);
 assert.match(pushFrequencyTiming(realtime,'paused',1000),/已暂停/);
});
