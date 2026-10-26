import { useId, type ReactNode } from 'react';
import { Button } from '@blade-hq/ui/components/button';
import { Check, MessageSquareMore, X } from 'lucide-react';
import type { ConfirmationCard as ConfirmationCardData } from '../shared/types';

export function ConfirmationCard({ messageId, confirmation, children }: {
  messageId: string;
  confirmation: ConfirmationCardData;
  children?: ReactNode;
}) {
  const titleId = useId();
  const response = confirmation.response;
  const binary = confirmation.options.every(option => option.value === 'confirm' || option.value === 'cancel');
  const status = response?.value === 'confirm' ? '已确认'
    : response?.value === 'cancel' ? '已取消'
    : response ? `已选择：${response.label}` : '历史确认事项';

  return <section className={`confirmation-card ${response ? 'answered' : ''}`} aria-labelledby={titleId} data-message-id={messageId}>
    <header className="confirmation-heading">
      <span className="confirmation-icon" aria-hidden="true"><MessageSquareMore size={18} /></span>
      <div><p className="confirmation-eyebrow">{binary ? '确认事项' : '选择方案'}</p><h3 id={titleId}>{confirmation.title}</h3></div>
    </header>
    {children && <div className="confirmation-body">{children}</div>}
    <output className={`confirmation-status ${response?.value === 'cancel' ? 'cancelled' : ''}`}>
      {response ? response.value === 'cancel' ? <X size={14} aria-hidden="true" /> : <Check size={14} aria-hidden="true" /> : null}
      <span>{status}</span>
    </output>
    <div className={`confirmation-options ${binary ? 'binary' : 'choices'}`}>
      {confirmation.options.map(option => {
        const selected = response?.value === option.value;
        return <Button key={option.value} type="button" variant={option.value === 'confirm' ? 'default' : 'outline'}
          className={`confirmation-option ${option.value === 'confirm' ? 'primary' : ''} ${selected ? 'selected' : ''}`}
          disabled aria-pressed={response ? selected : undefined}>
          {selected ? <Check size={16} aria-hidden="true" /> : null}
          <span><strong>{option.label}</strong>{option.description && <small>{option.description}</small>}</span>
        </Button>;
      })}
    </div>
    <p className="confirmation-note">{response ? '选择已保存。' : '历史卡片，仅供查看。'}</p>
  </section>;
}
