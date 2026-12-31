export interface DialogOptions {
  readonly onDismiss?: () => void;
  readonly onClosed?: () => void;
  readonly scrim?: boolean;
}

export interface DialogHandle {
  readonly element: HTMLElement;
  close(): void;
}

const FOCUSABLE = "a[href], button, input, select, textarea, [tabindex]";
const stacks = new WeakMap<HTMLElement, DialogHandle[]>();
const dimmed = new WeakSet<DialogHandle>();

function mark(root: HTMLElement, stack: readonly DialogHandle[]): void {
  root.classList.toggle("modal", stack.length > 0);
  root.classList.toggle("scrim", stack.some((h) => dimmed.has(h)));
}

export function trapIndex(count: number, index: number, backwards: boolean): number | null {
  if (count === 0) return null;
  if (index < 0) return backwards ? count - 1 : 0;
  if (backwards && index === 0) return count - 1;
  if (!backwards && index === count - 1) return 0;
  return null;
}

export function focusableIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) => el.tabIndex >= 0 && !(el as HTMLButtonElement).disabled && !el.closest("[hidden], [inert]") && el.getClientRects().length > 0,
  );
}

export function coarsePointer(): boolean {
  return typeof window !== "undefined" && (window.matchMedia?.("(pointer: coarse)").matches ?? false);
}

export function modalOpen(root: HTMLElement): boolean {
  return (stacks.get(root)?.length ?? 0) > 0;
}

export function openDialog(root: HTMLElement, element: HTMLElement, options: DialogOptions = {}): DialogHandle {
  const stack = stacks.get(root) ?? [];
  stacks.set(root, stack);
  const opener = element.ownerDocument.activeElement;
  const trigger = opener instanceof HTMLElement && opener !== element.ownerDocument.body ? opener : null;
  if (!element.hasAttribute("role")) element.setAttribute("role", "dialog");
  element.setAttribute("aria-modal", "true");
  if (!element.hasAttribute("tabindex")) element.tabIndex = -1;
  const onKey = (event: KeyboardEvent) => {
    if (stack[stack.length - 1] !== handle) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      options.onDismiss?.();
      return;
    }
    if (event.key !== "Tab") return;
    const items = focusableIn(element);
    const active = element.ownerDocument.activeElement;
    const next = trapIndex(items.length, items.indexOf(active as HTMLElement), event.shiftKey);
    if (items.length === 0) {
      event.preventDefault();
      element.focus();
    } else if (next !== null) {
      event.preventDefault();
      items[next]?.focus();
    }
  };
  const onScrim = (event: MouseEvent) => {
    if (event.target === root && stack[stack.length - 1] === handle) options.onDismiss?.();
  };
  let open = true;
  const handle: DialogHandle = {
    element,
    close: () => {
      if (!open) return;
      open = false;
      element.removeEventListener("keydown", onKey, true);
      root.removeEventListener("click", onScrim);
      element.remove();
      stack.splice(stack.indexOf(handle), 1);
      mark(root, stack);
      options.onClosed?.();
      const restore = stack[stack.length - 1]?.element ?? trigger;
      if (restore?.isConnected && !restore.closest("[inert]")) restore.focus();
    },
  };
  element.addEventListener("keydown", onKey, true);
  root.addEventListener("click", onScrim);
  if (options.scrim !== false) dimmed.add(handle);
  stack.push(handle);
  mark(root, stack);
  root.append(element);
  return handle;
}
