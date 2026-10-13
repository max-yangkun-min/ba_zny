import { useEffect, useRef, type ReactNode } from "react";

/** 弹层只管理交互；业务表单和保存逻辑留在页面。 */
export function useDialogFocus(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open || !ref.current) return;
    const dialog = ref.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusable = () => [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]')].filter(el => el.getClientRects().length);
    dialog.focus();
    const onKey = (event: KeyboardEvent) => {
      // 内层设置弹窗优先处理，避免同时关闭助手。
      if (dialog.querySelector('[aria-modal="true"]')) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeRef.current(); return; }
      if (event.key !== "Tab") return;
      event.stopPropagation();
      const controls = focusable();
      const first = controls[0], last = controls.at(-1);
      if (!first) { event.preventDefault(); dialog.focus(); return; }
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) { event.preventDefault(); last!.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog)) { event.preventDefault(); first.focus(); }
    };
    dialog.addEventListener("keydown", onKey);
    return () => { dialog.removeEventListener("keydown", onKey); if (previous?.isConnected) previous.focus(); };
  }, [open]);
  return ref;
}

export default function ModalShell({ children, onClose, label, className = "max-w-xl" }: { children: ReactNode; onClose: () => void; label: string; className?: string }) {
  const ref = useDialogFocus(true, onClose);
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div ref={ref} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} className={`modal-surface ${className}`} onClick={event => event.stopPropagation()}>
        {children}
      </div>
    </div>
  );
}
