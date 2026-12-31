import { describe, expect, it, vi } from "vitest";
import orbit from "../../../providers/physualizer/presets/orbit.physualizer.json";
import { createTranslator } from "../i18n";
import { checkDraft, countByTab } from "./diagnostics";
import { Draft, DRAFT_KEY_PREFIX, DraftStore, draftText, recoveryFor } from "./draft";
import { CodeEditor } from "./editor";
import { bindSaveShortcut, isSaveShortcut, type SaveAction, saveAction } from "./keys";
import { PreviewFrame, RecoveryBanner, renderTab, tabState } from "./layout";

const t = createTranslator({ url: "en", storage: null, languages: [] });

class MemoryStorage {
  readonly items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

const press = (target: EventTarget, key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};

describe("draft store", () => {
  it("keeps drafts per base preset and clears them", () => {
    const storage = new MemoryStorage();
    const store = new DraftStore(storage, () => 42);
    expect(store.put("bundled:orbit", "{}")).toBe(true);
    store.put("user:a", '{"a":1}');
    expect(store.get("bundled:orbit")).toEqual({ base: "bundled:orbit", json: "{}", savedAt: 42 });
    expect(store.get("user:a")?.json).toBe('{"a":1}');
    expect(store.get("user:b")).toBeNull();
    store.clear("bundled:orbit");
    expect(store.get("bundled:orbit")).toBeNull();
    expect(store.get("user:a")).not.toBeNull();
  });

  it("drops corrupt or mismatched records instead of failing", () => {
    const storage = new MemoryStorage();
    storage.setItem(`${DRAFT_KEY_PREFIX}x`, "{ not json");
    storage.setItem(`${DRAFT_KEY_PREFIX}y`, JSON.stringify({ base: "other", json: "{}" }));
    const store = new DraftStore(storage);
    expect(store.get("x")).toBeNull();
    expect(store.get("y")).toBeNull();
    expect(storage.items.size).toBe(0);
  });

  it("survives blocked or full storage", () => {
    const failing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    const store = new DraftStore(failing);
    expect(store.put("a", "{}")).toBe(false);
    expect(store.get("a")).toBeNull();
    expect(() => store.clear("a")).not.toThrow();
    expect(new DraftStore(null).put("a", "{}")).toBe(false);
  });
});

describe("draft recovery", () => {
  const base = draftText(orbit);
  const valid = (json: string) => checkDraft(json).ok;
  const stored = (json: string) => ({ base: "bundled:orbit", json, savedAt: 1 });

  it("ignores missing drafts and drafts equal to the stored preset", () => {
    expect(recoveryFor(null, base, valid)).toEqual({ kind: "none" });
    expect(recoveryFor(stored(base), base, valid)).toEqual({ kind: "none" });
  });

  it("recovers a changed draft that still validates", () => {
    const edited = new Draft(orbit);
    edited.setName("Orbit, edited");
    expect(recoveryFor(stored(edited.json), base, valid)).toMatchObject({ kind: "recovered", draft: { json: edited.json } });
  });

  it("marks drafts that do not parse or validate as broken", () => {
    expect(recoveryFor(stored("{ nope"), base, valid).kind).toBe("broken");
    const edited = new Draft(orbit);
    edited.setText("code", "frame { x = 1 +; }");
    expect(recoveryFor(stored(edited.json), base, valid).kind).toBe("broken");
    const throwing = () => {
      throw new Error("boom");
    };
    expect(recoveryFor(stored("{}"), base, throwing).kind).toBe("broken");
  });

  it("can restore a recovered broken JSON draft into the editor", () => {
    const draft = new Draft(orbit);
    draft.setText("json", "{ nope");
    expect(draft.editable).toBe(false);
    expect(draft.json).toBe("{ nope");
  });
});

describe("recovery banner", () => {
  it("offers Revert for a healthy draft and Discard for a broken one", () => {
    const banner = new RecoveryBanner(t);
    document.body.append(banner.element);
    expect(banner.kind).toBeNull();
    const revert = vi.fn();
    banner.show("recovered", revert);
    expect(banner.element.textContent).toContain("Recovered unsaved draft");
    const [action] = [...banner.element.querySelectorAll("button")];
    expect(action?.textContent).toBe("Revert");
    action?.click();
    expect(revert).toHaveBeenCalledOnce();
    banner.show("broken", revert);
    expect(banner.kind).toBe("broken");
    expect(action?.textContent).toBe("Discard draft");
    (banner.element.querySelector("button[aria-label='Dismiss']") as HTMLButtonElement).click();
    expect(banner.kind).toBeNull();
    action?.click();
    expect(revert).toHaveBeenCalledOnce();
    banner.element.remove();
  });
});

describe("save shortcut", () => {
  it("recognises Cmd+S and Ctrl+S only", () => {
    expect(isSaveShortcut({ key: "s", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(true);
    expect(isSaveShortcut({ key: "S", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false })).toBe(true);
    expect(isSaveShortcut({ key: "s", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBe(false);
    expect(isSaveShortcut({ key: "s", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true })).toBe(false);
    expect(isSaveShortcut({ key: "s", metaKey: true, ctrlKey: false, altKey: true, shiftKey: false })).toBe(false);
  });

  it("routes to Save when editable, otherwise Save as new", () => {
    expect(saveAction({ connected: true, editable: true })).toBe("save");
    expect(saveAction({ connected: true, editable: false })).toBe("save_as");
    expect(saveAction({ connected: false, editable: true })).toBe("unavailable");
  });

  it("always blocks the browser save dialog and runs the routed action", () => {
    const target = document.createElement("div");
    document.body.append(target);
    let state = { connected: true, editable: false };
    const runs: SaveAction[] = [];
    const unbind = bindSaveShortcut(target, () => state, (action) => runs.push(action));
    expect(press(target, "s", { ctrlKey: true }).defaultPrevented).toBe(true);
    state = { connected: true, editable: true };
    expect(press(target, "s", { metaKey: true }).defaultPrevented).toBe(true);
    state = { connected: false, editable: false };
    expect(press(target, "s", { metaKey: true }).defaultPrevented).toBe(true);
    expect(press(target, "s", { metaKey: true, repeat: true }).defaultPrevented).toBe(true);
    expect(press(target, "s").defaultPrevented).toBe(false);
    expect(runs).toEqual(["save_as", "save", "unavailable"]);
    unbind();
    expect(press(target, "s", { metaKey: true }).defaultPrevented).toBe(false);
    target.remove();
  });
});

describe("tab indicators", () => {
  it("shows layer presence on shader tabs and error counts", () => {
    const draft = new Draft({ format: 1, layers: { post: { shader: "x" } } });
    const counts = countByTab([
      { tab: "post", line: 1, column: 1, length: 1, where: "", message: "a" },
      { tab: "post", line: 2, column: 1, length: 1, where: "", message: "b" },
    ]);
    const has = (tab: "background" | "feedback" | "post") => draft.hasLayer(tab);
    expect(tabState("code", has, counts)).toEqual({ layer: null, errors: 0 });
    expect(tabState("background", has, counts)).toEqual({ layer: false, errors: 0 });
    expect(tabState("post", has, counts)).toEqual({ layer: true, errors: 2 });

    const button = document.createElement("button");
    renderTab(button, "Post", tabState("post", has, counts), t);
    expect(button.querySelector(".layer-dot")?.getAttribute("data-layer")).toBe("on");
    expect(button.querySelector(".tab-count")?.textContent).toBe("2");
    expect(button.classList.contains("has-errors")).toBe(true);
    expect(button.textContent).toContain("Post layer in use");
    expect(button.textContent).toContain("2 problems");

    renderTab(button, "Background", tabState("background", has, counts), t);
    expect(button.querySelector(".layer-dot")?.getAttribute("data-layer")).toBe("off");
    expect(button.querySelector(".tab-count")).toBeNull();
    expect(button.classList.contains("has-errors")).toBe(false);
    expect(button.textContent).toContain("No Background layer");

    renderTab(button, "Code", { layer: null, errors: 1 }, t);
    expect(button.querySelector(".layer-dot")).toBeNull();
    expect(button.textContent).toContain("1 problem");
  });
});

describe("preview frame", () => {
  it("labels the preview while it shows the last valid version", () => {
    const frame = new PreviewFrame(document.createElement("canvas"), t);
    expect(frame.stale).toBe(false);
    expect(frame.label.hidden).toBe(true);
    frame.setStale(true);
    expect(frame.stale).toBe(true);
    expect(frame.label.textContent).toBe("Showing last valid version");
    expect(frame.element.classList.contains("stale")).toBe(true);
    frame.setStale(false);
    expect(frame.label.hidden).toBe(true);
  });
});

describe("editor keyboard escape", () => {
  const setup = () => {
    const input = vi.fn();
    const editor = new CodeEditor("Code editor", input);
    document.body.append(editor.element);
    editor.value = "a";
    editor.textarea.focus();
    editor.textarea.setSelectionRange(1, 1);
    return { editor, input };
  };

  it("indents on Tab", () => {
    const { editor, input } = setup();
    expect(press(editor.textarea, "Tab").defaultPrevented).toBe(true);
    expect(editor.value).toBe("a  ");
    expect(input).toHaveBeenCalledWith("a  ");
    editor.element.remove();
  });

  it("lets Tab and Shift+Tab move focus after Escape", () => {
    const { editor } = setup();
    press(editor.textarea, "Escape");
    expect(editor.escaped).toBe(true);
    expect(editor.element.classList.contains("escaped")).toBe(true);
    expect(press(editor.textarea, "Tab").defaultPrevented).toBe(false);
    expect(editor.value).toBe("a");
    expect(editor.escaped).toBe(false);
    press(editor.textarea, "Escape");
    press(editor.textarea, "Shift", { shiftKey: true });
    expect(press(editor.textarea, "Tab", { shiftKey: true }).defaultPrevented).toBe(false);
    editor.element.remove();
  });

  it("disarms the escape on any other key or on blur", () => {
    const { editor } = setup();
    press(editor.textarea, "Escape");
    press(editor.textarea, "x");
    expect(press(editor.textarea, "Tab").defaultPrevented).toBe(true);
    press(editor.textarea, "Escape");
    editor.textarea.dispatchEvent(new FocusEvent("blur"));
    expect(editor.escaped).toBe(false);
    expect(press(editor.textarea, "Tab").defaultPrevented).toBe(true);
    editor.element.remove();
  });
});
