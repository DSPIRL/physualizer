import { describe, expect, it, vi } from "vitest";
import orbit from "../../../providers/physualizer/presets/orbit.physualizer.json";
import { createTranslator } from "../i18n";
import { checkDraft, countByTab } from "./diagnostics";
import { Draft, DRAFT_KEY_PREFIX, DraftStore, draftText, LEGACY_DRAFT_CLOCK_KEY, recoveryFor } from "./draft";
import { CodeEditor } from "./editor";
import { bindSaveShortcut, isSaveShortcut, type SaveAction, saveAction } from "./keys";
import { Banner, PreviewFrame, renderTab, stepTab, TabStrip, tabState, waitingBanner } from "./layout";
import { DraftKeeper, ExternalDrafts, feedOutcome, StudioDocument } from "./session";

const t = createTranslator({ url: "en", storage: null, languages: [] });

class MemoryStorage {
  readonly items = new Map<string, string>();
  get length(): number {
    return this.items.size;
  }
  key(index: number): string | null {
    return [...this.items.keys()][index] ?? null;
  }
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
    const store = new DraftStore(storage, () => 42, "me");
    expect(store.put("bundled:orbit", "{}")).toBe("ok");
    store.put("user:a", '{"a":1}');
    expect(store.get("bundled:orbit")).toEqual({ base: "bundled:orbit", json: "{}", savedAt: 42, writer: "me" });
    expect(store.get("user:a")?.json).toBe('{"a":1}');
    expect(store.get("user:b")).toBeNull();
    store.clear("bundled:orbit");
    expect(store.get("bundled:orbit")).toBeNull();
    expect(store.get("user:a")).not.toBeNull();
  });

  it("keeps revision order across a deletion even when clocks disagree", () => {
    const storage = new MemoryStorage();
    const first = new DraftStore(storage, () => 1000, "first");
    first.get("user:a");
    first.put("user:a", "one");
    expect(first.clear("user:a")).toBe(true);
    const second = new DraftStore(storage, () => 10, "second");
    expect(second.get("user:a")).toBeNull();
    expect(second.put("user:a", "two")).toBe("ok");
    const key = `${DRAFT_KEY_PREFIX}user:a`;
    expect(first.foreign(key, storage.getItem(key))?.json).toBe("two");
    expect(first.put("user:a", "three")).toBe("conflict");
    expect(first.get("user:a")?.json).toBe("two");
    expect(storage.getItem(LEGACY_DRAFT_CLOCK_KEY)).toBeNull();
  });

  it("detects conflicts despite corrupt stored revisions", () => {
    const key = `${DRAFT_KEY_PREFIX}user:a`;
    for (const bad of [1e308, 2 ** 53, Number.NaN, -5, "12", 1.5, null]) {
      const storage = new MemoryStorage();
      storage.setItem(key, JSON.stringify({ base: "user:a", json: "old", savedAt: bad, writer: "old" }));
      const first = new DraftStore(storage, () => 1000, "first");
      expect(first.get("user:a")?.savedAt).toBe(0);
      const second = new DraftStore(storage, () => 1000, "second");
      second.get("user:a");
      expect(second.put("user:a", "two")).toBe("ok");
      const stamped = JSON.parse(storage.getItem(key) ?? "{}").savedAt;
      expect(Number.isSafeInteger(stamped) && stamped >= 1000).toBe(true);
      expect(first.foreign(key, storage.getItem(key))?.json).toBe("two");
      expect(first.put("user:a", "three")).toBe("conflict");

      storage.setItem(key, JSON.stringify({ base: "user:a", deleted: true, savedAt: bad, writer: "old" }));
      const third = new DraftStore(storage, () => 50, "third");
      expect(third.get("user:a")).toBeNull();
      expect(third.put("user:a", "four")).toBe("ok");
      expect(JSON.parse(storage.getItem(key) ?? "{}").savedAt).toBe(50);
    }
  });

  it("re-stamps a recovered record with a corrupt revision on the next write", () => {
    const storage = new MemoryStorage();
    const key = `${DRAFT_KEY_PREFIX}user:a`;
    storage.setItem(key, JSON.stringify({ base: "user:a", json: "same", savedAt: 1e308, writer: "me" }));
    const store = new DraftStore(storage, () => 77, "me");
    expect(store.get("user:a")?.json).toBe("same");
    expect(store.put("user:a", "same")).toBe("ok");
    expect(JSON.parse(storage.getItem(key) ?? "{}").savedAt).toBe(77);
  });

  it("never lets a revision stall or pass the safe integer range", () => {
    const storage = new MemoryStorage();
    const key = `${DRAFT_KEY_PREFIX}a`;
    const store = new DraftStore(storage, () => Number.MAX_SAFE_INTEGER, "me");
    store.put("a", "one");
    const first = JSON.parse(storage.getItem(key) ?? "{}").savedAt;
    store.put("a", "two");
    const second = JSON.parse(storage.getItem(key) ?? "{}").savedAt;
    expect(second).toBeGreaterThan(first);
    expect(Number.isSafeInteger(second)).toBe(true);
    expect(new DraftStore(storage, () => Number.NaN, "x").put("b", "y")).toBe("ok");
  });

  it("prunes only deletion markers older than 90 days and removes the old clock key", () => {
    const day = 24 * 60 * 60 * 1000;
    const now = 400 * day;
    const storage = new MemoryStorage();
    const put = (base: string, value: Record<string, unknown>) => storage.setItem(`${DRAFT_KEY_PREFIX}${base}`, JSON.stringify({ base, writer: "w", ...value }));
    put("old-marker", { deleted: true, savedAt: now - 91 * day });
    put("recent-marker", { deleted: true, savedAt: now - 89 * day });
    put("old-live", { json: "keep", savedAt: now - 300 * day });
    put("future-marker", { deleted: true, savedAt: now + day });
    storage.setItem(LEGACY_DRAFT_CLOCK_KEY, "1e308");
    storage.setItem("unrelated", "x");
    const store = new DraftStore(storage, () => now, "me");
    expect(store.sweep()).toBe(1);
    expect(storage.getItem(`${DRAFT_KEY_PREFIX}old-marker`)).toBeNull();
    expect(storage.getItem(`${DRAFT_KEY_PREFIX}recent-marker`)).not.toBeNull();
    expect(storage.getItem(`${DRAFT_KEY_PREFIX}future-marker`)).not.toBeNull();
    expect(store.get("old-live")?.json).toBe("keep");
    expect(storage.getItem(LEGACY_DRAFT_CLOCK_KEY)).toBeNull();
    expect(storage.getItem("unrelated")).toBe("x");
    const behind = new DraftStore(storage, () => now - 200 * day, "behind");
    expect(behind.sweep()).toBe(0);
    expect(storage.getItem(`${DRAFT_KEY_PREFIX}recent-marker`)).not.toBeNull();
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
    expect(store.put("a", "{}")).toBe("failed");
    expect(store.get("a")).toBeNull();
    expect(() => store.clear("a")).not.toThrow();
    expect(new DraftStore(null).put("a", "{}")).toBe("failed");
    expect(new DraftStore(null).available).toBe(false);
  });
});

describe("draft recovery", () => {
  const base = draftText(orbit);
  const valid = (json: string) => checkDraft(json).ok;
  const stored = (json: string) => ({ base: "bundled:orbit", json, savedAt: 1, writer: "w" });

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

describe("drafts across tabs", () => {
  const twoTabs = () => {
    const storage = new MemoryStorage();
    let clock = 100;
    const now = () => clock++;
    return { storage, first: new DraftStore(storage, now, "first"), second: new DraftStore(storage, now, "second") };
  };

  it("does not overwrite or clear a newer draft written by another tab", () => {
    const { first, second } = twoTabs();
    first.get("user:a");
    second.get("user:a");
    expect(first.put("user:a", "one")).toBe("ok");
    expect(second.put("user:a", "two")).toBe("conflict");
    expect(second.clear("user:a")).toBe(false);
    expect(first.get("user:a")?.json).toBe("one");
  });

  it("lets a tab take over once it has seen the other draft", () => {
    const { first, second } = twoTabs();
    first.get("user:a");
    first.put("user:a", "one");
    const record = second.get("user:a");
    expect(record?.writer).toBe("first");
    expect(second.put("user:a", "two")).toBe("ok");
    expect(first.put("user:a", "three")).toBe("conflict");
    expect(first.clear("user:a")).toBe(false);
    expect(second.clear("user:a")).toBe(true);
  });

  it("reports newer foreign writes from storage events and ignores its own", () => {
    const { storage, first, second } = twoTabs();
    first.get("user:a");
    second.get("user:a");
    first.put("user:a", "one");
    const key = `${DRAFT_KEY_PREFIX}user:a`;
    const value = storage.getItem(key);
    expect(second.foreign(key, value)?.json).toBe("one");
    expect(first.foreign(key, value)).toBeNull();
    expect(second.foreign("other", value)).toBeNull();
    expect(second.foreign(key, null)).toBeNull();
    const record = second.foreign(key, value);
    if (record) second.acknowledge(record);
    expect(second.foreign(key, value)).toBeNull();
    expect(second.put("user:a", "two")).toBe("ok");
  });

  it("clears only a draft that still matches when asked to", () => {
    const { first } = twoTabs();
    first.put("a", "one");
    expect(first.clear("a", "other")).toBe(false);
    expect(first.clear("a", "one")).toBe(true);
    expect(first.get("a")).toBeNull();
  });
});

describe("save settlement", () => {
  const preset = (name: string) => ({ ...structuredClone(orbit), meta: { ...orbit.meta, name } });

  it("does not mark another document clean when an earlier save finishes", () => {
    const store = new DraftStore(new MemoryStorage(), () => 1, "me");
    const doc = new StudioDocument(preset("A"));
    doc.open("user:a", preset("A"));
    doc.draft.setName("A edited");
    doc.touch();
    store.put("user:a", doc.draft.json);
    const body = structuredClone(doc.draft.value);
    const stamp = doc.stamp();
    doc.open("user:b", preset("B"));
    doc.draft.setName("B edited");
    doc.touch();
    store.put("user:b", doc.draft.json);
    expect(doc.settleSave(stamp, "user:a", body, store)).toBe("stale");
    expect(doc.baseId).toBe("user:b");
    expect(doc.dirty).toBe(true);
    expect(doc.draft.name).toBe("B edited");
    expect(store.get("user:b")?.json).toBe(doc.draft.json);
    expect(store.get("user:a")).toBeNull();
  });

  it("keeps the document dirty when it changed while saving", () => {
    const store = new DraftStore(new MemoryStorage(), () => 1, "me");
    const doc = new StudioDocument(preset("A"));
    doc.open("bundled:orbit", preset("A"));
    doc.touch();
    store.put("bundled:orbit", doc.draft.json);
    const body = structuredClone(doc.draft.value);
    const stamp = doc.stamp();
    doc.draft.setName("later");
    doc.touch();
    expect(doc.settleSave(stamp, "user:new", body, store)).toBe("edited");
    expect(doc.baseId).toBe("user:new");
    expect(doc.dirty).toBe(true);
    expect(store.get("bundled:orbit")).toBeNull();
    expect(doc.base).not.toBe(body);
  });

  it("never persists over an existing draft while waiting for a requested preset", () => {
    const store = new DraftStore(new MemoryStorage(), () => 1, "me");
    store.put("bundled:orbit", "earlier draft");
    const doc = new StudioDocument(preset("A"));
    doc.locked = true;
    doc.open("bundled:orbit", preset("A"));
    expect(doc.editable).toBe(false);
    doc.touch();
    expect(doc.persistTo(store)).toBe("skipped");
    expect(store.get("bundled:orbit")?.json).toBe("earlier draft");
    doc.locked = false;
    expect(doc.editable).toBe(true);
    expect(doc.persistTo(store)).toBe("ok");
    expect(new StudioDocument(preset("A")).persistTo(store)).toBe("skipped");
  });

  it("marks the same unchanged document clean and copies the base", () => {
    const store = new DraftStore(new MemoryStorage(), () => 1, "me");
    const doc = new StudioDocument(preset("A"));
    doc.open("user:a", preset("A"));
    doc.touch();
    store.put("user:a", doc.draft.json);
    const body = structuredClone(doc.draft.value);
    expect(doc.settleSave(doc.stamp(), "user:a", body, store)).toBe("current");
    expect(doc.dirty).toBe(false);
    expect(store.get("user:a")).toBeNull();
    doc.draft.setName("mutated");
    expect((doc.base["meta"] as { name: string }).name).toBe("A");
  });
});

describe("draft keeper", () => {
  const preset = (name: string) => ({ ...structuredClone(orbit), meta: { ...orbit.meta, name } });
  const setup = () => {
    const storage = new MemoryStorage();
    const store = new DraftStore(storage, () => 1, "me");
    const doc = new StudioDocument(preset("A"));
    doc.open("user:a", preset("A"));
    store.get("user:a");
    const results: string[] = [];
    const keeper = new DraftKeeper(doc, store, 300, (r) => results.push(r));
    return { storage, store, doc, keeper, results };
  };

  it("does not bring a discarded draft back from the pending debounce", () => {
    vi.useFakeTimers();
    try {
      const { store, doc, keeper } = setup();
      doc.draft.setName("edited");
      doc.touch();
      store.put("user:a", doc.draft.json);
      const after = vi.fn();
      keeper.schedule(after);
      keeper.discard("user:a");
      expect(keeper.pending).toBe(false);
      vi.advanceTimersByTime(1000);
      expect(after).not.toHaveBeenCalled();
      expect(store.get("user:a")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("persists and runs the check when the debounce fires", () => {
    vi.useFakeTimers();
    try {
      const { store, doc, keeper, results } = setup();
      doc.touch();
      const after = vi.fn();
      keeper.schedule(after);
      vi.advanceTimersByTime(300);
      expect(after).toHaveBeenCalledOnce();
      expect(results).toEqual(["ok"]);
      expect(store.get("user:a")?.json).toBe(doc.draft.json);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a silent switch while another tab holds a newer draft", () => {
    const { storage, doc, keeper } = setup();
    expect(keeper.leave()).toBe("skipped");
    const other = new DraftStore(storage, () => 50, "other");
    other.get("user:a");
    other.put("user:a", "theirs");
    doc.draft.setName("mine");
    doc.touch();
    expect(keeper.leave()).toBe("conflict");
    expect(new DraftStore(storage).get("user:a")?.json).toBe("theirs");
    const blocked = new DraftKeeper(doc, new DraftStore(null), 300);
    expect(blocked.leave()).toBe("failed");
  });
});

describe("external drafts", () => {
  const record = (json: string, savedAt: number) => ({ base: "user:a", json, savedAt, writer: "other" });

  it("holds the newest external draft and acknowledges it when taken", () => {
    const storage = new MemoryStorage();
    const store = new DraftStore(storage, () => 1, "me");
    const other = new DraftStore(storage, () => 10, "other");
    store.get("user:a");
    other.get("user:a");
    other.put("user:a", "v1");
    const external = new ExternalDrafts(store);
    expect(external.offer(record("v1", 10))).toBe("new");
    other.put("user:a", "v2");
    const v2 = store.foreign(`${DRAFT_KEY_PREFIX}user:a`, storage.getItem(`${DRAFT_KEY_PREFIX}user:a`));
    expect(v2?.json).toBe("v2");
    if (v2) expect(external.offer(v2)).toBe("updated");
    expect(external.offer(record("v1", 10))).toBe("ignored");
    expect(external.latest?.json).toBe("v2");
    expect(external.take()?.json).toBe("v2");
    expect(external.latest).toBeNull();
    expect(store.put("user:a", "mine")).toBe("ok");
    expect(external.offer({ ...record("b", 1), base: "user:b" })).toBe("new");
    external.reset();
    expect(external.latest).toBeNull();
  });
});

describe("feed outcome", () => {
  it("unlocks a pending lookup in every terminal state", () => {
    expect(feedOutcome("streaming")).toBe("ready");
    expect(feedOutcome("waiting")).toBe("ready");
    expect(feedOutcome("connecting")).toBe("pending");
    expect(feedOutcome("auth_failed")).toBe("needs_token");
    expect(feedOutcome("incompatible")).toBe("failed");
    expect(feedOutcome("stopped")).toBe("failed");
  });
});

describe("banner", () => {
  it("offers Stop waiting on the waiting banner", () => {
    const banner = new Banner(t);
    document.body.append(banner.element);
    const stop = vi.fn();
    banner.show(waitingBanner(t, stop));
    expect(banner.topic).toBe("waiting");
    expect(banner.element.textContent).toContain("Waiting for the preset store");
    expect((banner.element.querySelector(".banner-dismiss") as HTMLButtonElement).hidden).toBe(true);
    const action = banner.element.querySelector(".banner-actions button") as HTMLButtonElement;
    expect(action.textContent).toBe("Stop waiting");
    action.click();
    expect(stop).toHaveBeenCalledOnce();
    banner.element.remove();
  });

  it("keeps a non-dismissible banner up", () => {
    const banner = new Banner(t);
    document.body.append(banner.element);
    banner.show({ topic: "waiting", tone: "info", text: "Waiting", dismissible: false });
    const dismiss = banner.element.querySelector("button[aria-label='Dismiss']") as HTMLButtonElement;
    expect(dismiss.hidden).toBe(true);
    dismiss.click();
    expect(banner.topic).toBe("waiting");
    expect(banner.element.hidden).toBe(false);
    banner.show({ topic: "recovery", tone: "info", text: "x" });
    expect(dismiss.hidden).toBe(false);
    banner.element.remove();
  });

  it("shows actions for the current content and hides by topic", () => {
    const banner = new Banner(t);
    document.body.append(banner.element);
    expect(banner.topic).toBeNull();
    const revert = vi.fn();
    const dismissed = vi.fn();
    banner.show({ topic: "recovery", tone: "info", text: "Recovered unsaved draft", actions: [{ label: "Revert", run: revert }], onDismiss: dismissed });
    expect(banner.element.textContent).toContain("Recovered unsaved draft");
    const action = banner.element.querySelector(".banner-actions button") as HTMLButtonElement;
    expect(action.textContent).toBe("Revert");
    action.click();
    expect(revert).toHaveBeenCalledOnce();
    banner.hide("waiting");
    expect(banner.topic).toBe("recovery");
    (banner.element.querySelector("button[aria-label='Dismiss']") as HTMLButtonElement).click();
    expect(banner.topic).toBeNull();
    expect(dismissed).toHaveBeenCalledOnce();
    action.click();
    expect(revert).toHaveBeenCalledOnce();
    banner.show({ topic: "external", tone: "warn", text: "x" });
    expect(banner.element.dataset["tone"]).toBe("warn");
    expect(banner.element.querySelectorAll(".banner-actions button")).toHaveLength(0);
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
    state = { connected: true, editable: true, modal: true } as typeof state;
    expect(press(target, "s", { metaKey: true }).defaultPrevented).toBe(true);
    state = { connected: true, editable: true, gated: true } as typeof state;
    expect(press(target, "s", { metaKey: true }).defaultPrevented).toBe(false);
    expect(runs).toHaveLength(3);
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

describe("tab strip", () => {
  it("steps with arrows, Home and End", () => {
    expect(stepTab(5, 0, "ArrowLeft")).toBe(4);
    expect(stepTab(5, 4, "ArrowRight")).toBe(0);
    expect(stepTab(5, 2, "Home")).toBe(0);
    expect(stepTab(5, 2, "End")).toBe(4);
    expect(stepTab(5, 2, "a")).toBeNull();
    expect(stepTab(0, 0, "Home")).toBeNull();
  });

  it("is a single tab stop with roving focus and skips unchanged renders", () => {
    const selected: string[] = [];
    const strip: TabStrip<"code" | "post" | "json"> = new TabStrip(["code", "post", "json"], "t", (tab) => {
      selected.push(tab);
      strip.select(tab);
    });
    document.body.append(strip.element);
    strip.select("code");
    const buttons = [...strip.element.querySelectorAll("button")];
    expect(buttons.map((b) => b.tabIndex)).toEqual([0, -1, -1]);
    buttons[0]?.focus();
    press(buttons[0] as HTMLElement, "ArrowRight");
    expect(selected).toEqual(["post"]);
    expect(document.activeElement).toBe(buttons[1]);
    expect(buttons.map((b) => b.tabIndex)).toEqual([-1, 0, -1]);
    press(buttons[1] as HTMLElement, "End");
    expect(strip.selected).toBe("json");
    expect(buttons[2]?.getAttribute("aria-selected")).toBe("true");
    expect(strip.id("post")).toBe("t-post");
    expect(strip.render("post", "Post", { layer: true, errors: 0 }, t)).toBe(true);
    expect(strip.render("post", "Post", { layer: true, errors: 0 }, t)).toBe(false);
    expect(strip.render("post", "Post", { layer: true, errors: 1 }, t)).toBe(true);
    strip.element.remove();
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

  it("says when the server requires Safe Mode", () => {
    const frame = new PreviewFrame(document.createElement("canvas"), t);
    expect(frame.safe.hidden).toBe(true);
    frame.setSafeRequired(true);
    expect(frame.safe.hidden).toBe(false);
    expect(frame.safe.textContent).toBe("The server requires Safe Mode");
    frame.setSafeRequired(false);
    expect(frame.safe.hidden).toBe(true);
  });
});

describe("editor keyboard escape", () => {
  let escapeChanges: boolean[] = [];
  const setup = () => {
    const input = vi.fn();
    const changes: boolean[] = [];
    const editor = new CodeEditor("Code editor", input, (armed) => changes.push(armed));
    escapeChanges = changes;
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

  it("leaves read-only text alone and lets Tab move focus", () => {
    const { editor, input } = setup();
    editor.readOnly = true;
    expect(press(editor.textarea, "Tab").defaultPrevented).toBe(false);
    expect(press(editor.textarea, "Tab", { shiftKey: true }).defaultPrevented).toBe(false);
    expect(editor.value).toBe("a");
    expect(input).not.toHaveBeenCalled();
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
    press(editor.textarea, "Escape");
    editor.textarea.dispatchEvent(new Event("pointerdown"));
    expect(editor.escaped).toBe(false);
    expect(escapeChanges).toEqual([true, false, true, false, true, false]);
    editor.element.remove();
  });
});
