import { useRef, useState, type ReactNode } from 'react';
import { Dialog, DialogContent, DialogTitle } from '@blade-hq/ui/components/dialog';
import { X } from 'lucide-react';

export function Modal({ title, children, onClose, wide, className = '', titleAction, dismissible = true }: {
  title: string; children: ReactNode; onClose: () => void | Promise<void>; wide?: boolean;
  className?: string; titleAction?: ReactNode; dismissible?: boolean;
}) {
  // These dialogs are opened by product state rather than DialogTrigger.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  const content = useRef<HTMLDivElement>(null);
  return <Dialog open onOpenChange={open => { if (!open && dismissible) void onClose(); }}>
    <DialogContent ref={content} className={`modal ring-0 ${wide ? 'wide' : ''} ${className}`} showCloseButton={false} aria-modal="true" aria-describedby={undefined}
      onInteractOutside={event => { if (!dismissible) event.preventDefault(); }}
      onEscapeKeyDown={event => { if (!dismissible) event.preventDefault(); }}
      onOpenAutoFocus={event => {
        const target = content.current?.querySelector<HTMLElement>('[data-autofocus]') ?? content.current?.querySelector<HTMLElement>('[aria-label="关闭"]');
        if (target) { event.preventDefault(); target.focus(); }
      }}
      onCloseAutoFocus={event => {
        event.preventDefault();
        if (opener?.isConnected && !opener.closest('[inert]')) opener.focus({ preventScroll: true });
      }}>
      <header><div className="modal-title"><DialogTitle title={title}>{title}</DialogTitle>{titleAction}</div><button type="button" onClick={() => { if (dismissible) void onClose(); }} disabled={!dismissible} aria-label="关闭"><X size={19} /></button></header>
      {children}
    </DialogContent>
  </Dialog>;
}
