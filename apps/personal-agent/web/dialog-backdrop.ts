import { useRef, type MouseEvent, type PointerEvent } from 'react';

// Require both ends of a click on the backdrop, so dragging from inside stays safe.
export function useDialogBackdrop(onClose: () => void) {
  const startedOutside = useRef(false);
  const outside = (event: MouseEvent<HTMLDialogElement> | PointerEvent<HTMLDialogElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return event.target === event.currentTarget && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom);
  };
  return {
    onPointerDown: (event: PointerEvent<HTMLDialogElement>) => { event.stopPropagation(); startedOutside.current = outside(event); },
    onClick: (event: MouseEvent<HTMLDialogElement>) => {
      event.stopPropagation();
      if (startedOutside.current && outside(event)) onClose();
      startedOutside.current = false;
    },
  };
}
