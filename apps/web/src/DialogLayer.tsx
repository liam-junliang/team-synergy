import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const layers: HTMLDivElement[] = [];
let suspendedRoot: HTMLElement | undefined;
const priorVisibility = new WeakMap<HTMLElement, string | null>();

function suspend(element: HTMLElement) {
  priorVisibility.set(element, element.getAttribute('aria-hidden'));
  element.inert = true;
  element.setAttribute('aria-hidden', 'true');
}

function resume(element: HTMLElement) {
  const previous = priorVisibility.get(element);
  if (previous === undefined) return;
  priorVisibility.delete(element);
  element.inert = false;
  if (previous === null) element.removeAttribute('aria-hidden');
  else element.setAttribute('aria-hidden', previous);
}

// Only the top portal is interactive. The page may have been hidden before the first dialog opened.
export function registerDialogLayer(element: HTMLDivElement, root: HTMLElement | null) {
  const previous = layers.at(-1);
  if (previous) suspend(previous);
  else if (root && !root.inert && !root.contains(element)) {
    suspendedRoot = root;
    suspend(root);
  }
  layers.push(element);
  return () => {
    const index = layers.indexOf(element);
    if (index < 0) return false;
    const wasTop = index === layers.length - 1;
    layers.splice(index, 1);
    resume(element);
    if (!wasTop) return false;
    const next = layers.at(-1);
    if (next) resume(next);
    else if (suspendedRoot) {
      resume(suspendedRoot);
      suspendedRoot = undefined;
    }
    return true;
  };
}
const focusableSelector = 'button, input:not([type="hidden"]), textarea, select, a[href], iframe, summary, [tabindex]';

function focusableWithin(layer: HTMLDivElement): HTMLElement[] {
  return Array.from(layer.querySelectorAll<HTMLElement>(focusableSelector)).filter(element =>
    element.tabIndex >= 0 && !element.matches(':disabled') && element.getClientRects().length > 0,
  );
}

export function DialogLayer({ className, onDismiss, dismissDisabled = false, children }: {
  className: string;
  onDismiss: () => void;
  dismissDisabled?: boolean;
  children: ReactNode;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const pointerOnBackdrop = useRef(false);
  const dismiss = useRef({ onDismiss, dismissDisabled });
  dismiss.current = { onDismiss, dismissDisabled };
  const [opener] = useState(() =>
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );

  useEffect(() => {
    const element = layer.current;
    if (!element) return;
    if (!element.contains(document.activeElement)) {
      (focusableWithin(element)[0] ?? element).focus({ preventScroll: true });
    }
    const unregister = registerDialogLayer(element, document.getElementById('root'));
    function handleKey(event: KeyboardEvent) {
      if (!element || layers.at(-1) !== element || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        if (!event.repeat && !dismiss.current.dismissDisabled) dismiss.current.onDismiss();
      } else if (event.key === 'Tab') {
        const elements = focusableWithin(element);
        const first = elements[0];
        const last = elements.at(-1);
        const active = document.activeElement;
        if (!elements.some(control => control === active) || active === (event.shiftKey ? first : last)) {
          event.preventDefault();
          ((event.shiftKey ? last : first) ?? element).focus({ preventScroll: true });
        }
      }
    }
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('keydown', handleKey);
      if (!unregister()) return;
      queueMicrotask(() => {
        const top = layers.at(-1);
        if (top?.contains(document.activeElement)) return;
        // A closing dialog may have transferred focus to a specific document line.
        if (!top && document.activeElement && document.activeElement !== document.body) return;
        if (opener?.isConnected && (!top || top.contains(opener))) opener.focus({ preventScroll: true });
        else if (top) (focusableWithin(top)[0] ?? top).focus({ preventScroll: true });
      });
    };
  }, [opener]);

  const overlay = <div ref={layer} role="presentation" tabIndex={-1}
    className={`fixed inset-0 z-[70] outline-none ${className}`}
    onPointerDown={event => { pointerOnBackdrop.current = event.target === event.currentTarget && event.button === 0; }}
    onClick={event => {
      const startedOnBackdrop = pointerOnBackdrop.current;
      pointerOnBackdrop.current = false;
      if (!startedOnBackdrop || event.target !== event.currentTarget || layer.current !== layers.at(-1)) return;
      event.stopPropagation();
      if (!dismissDisabled) onDismiss();
    }}
  >{children}</div>;
  return typeof document === 'undefined' ? overlay : createPortal(overlay, document.body);
}
