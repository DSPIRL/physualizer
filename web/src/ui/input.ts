export type Action = "next" | "previous" | "pause" | "fullscreen" | "hud" | "safe" | "favourite" | "sync" | "player" | "customize" | "studio" | "browser" | "help" | "close";

export interface KeyLike {
  readonly key: string;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
}

const KEYS: Readonly<Record<string, Action>> = {
  ArrowRight: "next",
  ArrowLeft: "previous",
  " ": "pause",
  f: "fullscreen",
  h: "hud",
  s: "safe",
  l: "favourite",
  t: "sync",
  p: "player",
  c: "customize",
  e: "studio",
  b: "browser",
  "?": "help",
  Escape: "close",
};

export const SHORTCUTS: readonly { readonly keys: readonly string[]; readonly action: Exclude<Action, "close"> }[] = [
  { keys: ["→"], action: "next" },
  { keys: ["←"], action: "previous" },
  { keys: ["Space"], action: "pause" },
  { keys: ["F"], action: "fullscreen" },
  { keys: ["H"], action: "hud" },
  { keys: ["S"], action: "safe" },
  { keys: ["L"], action: "favourite" },
  { keys: ["T"], action: "sync" },
  { keys: ["P"], action: "player" },
  { keys: ["C"], action: "customize" },
  { keys: ["E"], action: "studio" },
  { keys: ["B"], action: "browser" },
  { keys: ["?"], action: "help" },
];

export function actionForKey(event: KeyLike): Action | null {
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  return KEYS[key] ?? null;
}

export function isTypingTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

export const SWIPE_MIN_PX = 60;
export const SWIPE_MAX_MS = 800;

export function swipeAction(dx: number, dy: number, durationMs: number): "next" | "previous" | null {
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || durationMs > SWIPE_MAX_MS) return null;
  if (Math.abs(dx) < SWIPE_MIN_PX || Math.abs(dx) < Math.abs(dy) * 1.5) return null;
  return dx < 0 ? "next" : "previous";
}

export function attachSwipe(element: HTMLElement, onSwipe: (action: "next" | "previous") => void, onTap?: () => void): void {
  let start: { x: number; y: number; t: number; id: number } | null = null;
  element.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse") return;
    start = { x: event.clientX, y: event.clientY, t: event.timeStamp, id: event.pointerId };
  });
  element.addEventListener("pointerup", (event) => {
    if (!start || start.id !== event.pointerId) return;
    const action = swipeAction(event.clientX - start.x, event.clientY - start.y, event.timeStamp - start.t);
    start = null;
    if (action) onSwipe(action);
    else onTap?.();
  });
  element.addEventListener("pointercancel", () => {
    start = null;
  });
}

export function attachWake(target: EventTarget, stage: Node, ignore: Node, wake: () => void): void {
  target.addEventListener(
    "pointermove",
    (event) => {
      if ((event as PointerEvent).pointerType === "mouse") wake();
    },
    { passive: true },
  );
  target.addEventListener(
    "pointerdown",
    (event) => {
      const { pointerType, target: hit } = event as PointerEvent;
      if (hit instanceof Node && ignore.contains(hit)) return;
      if (pointerType === "mouse" || hit !== stage) wake();
    },
    { passive: true },
  );
}

export function isStageTarget(target: EventTarget | null, stage: readonly EventTarget[]): boolean {
  return target === null || stage.includes(target);
}
