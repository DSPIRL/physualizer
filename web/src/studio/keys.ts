export type SaveAction = "save" | "save_as" | "unavailable";

export interface SaveState {
  readonly connected: boolean;
  readonly editable: boolean;
  readonly gated?: boolean;
  readonly modal?: boolean;
}

export function isSaveShortcut(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): boolean {
  return (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s";
}

export function saveAction(state: SaveState): SaveAction {
  if (!state.connected) return "unavailable";
  return state.editable ? "save" : "save_as";
}

export function bindSaveShortcut(target: EventTarget, state: () => SaveState, run: (action: SaveAction) => void): () => void {
  const onKey = (event: Event) => {
    if (!(event instanceof KeyboardEvent) || !isSaveShortcut(event)) return;
    const current = state();
    if (current.gated) return;
    event.preventDefault();
    if (event.repeat || current.modal) return;
    run(saveAction(current));
  };
  target.addEventListener("keydown", onKey, true);
  return () => target.removeEventListener("keydown", onKey, true);
}
