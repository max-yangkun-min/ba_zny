import {pushFrequencyTiming} from '../shared/push-frequency';
import {Switch} from '@blade-hq/ui/components/switch';
import {useId} from 'react';
import {RadioGroup,RadioGroupItem} from '@blade-hq/ui/components/radio-group';
import type {ConnectorPushSettings} from '@blade-hq/agent-client';

const titles:Record<string,string>={personal:'私聊和 @ 我',group_digest:'其他群消息',new_mail:'新邮件',bulk_digest:'群发邮件'};

export function PushFrequencySettings({connector,settings,state,pending,onChange,onAckChange}:{
  connector:string;settings:ConnectorPushSettings;state?:string;pending:boolean;onChange:(item:string,value:string)=>void;onAckChange:(enabled:boolean)=>void;
}) {
  const prefix=useId();
  return <details className="push-frequency">
    <summary>推送频率{pending && <span role="status">正在保存…</span>}</summary>
    <div className="push-frequency-body" aria-busy={pending}>
      {connector==='connector.builtin.feishu' && typeof settings.ack_reaction==='boolean' && <div className="push-frequency-row">
        <div><label htmlFor={`${prefix}-ack`}><strong>有人找机器人时先回个表情</strong></label><p>私聊机器人或在群里 @ 机器人时，机器人先回“敲键盘”表情，再交给助手处理。</p>
          {settings.ack_reaction_available===false && <p>{settings.ack_reaction ? '机器人暂时不能添加表情；偏好已保留，具备能力后生效。' : '机器人暂时不能添加表情，仍可保存偏好。'}</p>}
        </div>
        <Switch className="push-ack-switch" id={`${prefix}-ack`} aria-label="有人找机器人时先回个表情" checked={settings.ack_reaction} disabled={pending} onCheckedChange={onAckChange}/>
      </div>}

      {connector==='connector.builtin.feishu' && <div className="push-frequency-row">
        <div><strong>机器人收到的消息</strong><p>发给机器人的私聊、群里 @ 机器人，由飞书实时推送。</p></div><span className="push-frequency-fixed">实时</span>
      </div>}
      {settings.items.map(item=><div className="push-frequency-row" key={item.id}>
        <div><strong id={`${prefix}-${item.id}`}>{titles[item.id] ?? item.description}</strong><p>{item.description}</p></div>
        <RadioGroup className="push-frequency-options" aria-labelledby={`${prefix}-${item.id}`} value={item.value} disabled={pending} orientation="horizontal"
          onValueChange={value=>{if(value!==item.value)onChange(item.id,value)}}>
          {item.options.map(option=><label className="push-frequency-option" key={option.value}>
            <RadioGroupItem value={option.value} aria-label={option.label}/><span>{option.label}</span>
          </label>)}
        </RadioGroup>
        <p className="push-frequency-timing">{pushFrequencyTiming(item,state)}</p>
      </div>)}
    </div>
  </details>;
}
