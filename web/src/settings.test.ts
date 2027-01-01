import { afterEach, describe, expect, it, vi } from "vitest";
import fixtures from "../../tests/fixtures/protocol_v2.json";
import { sanitizeSwitch } from "./preset/policy";
import { DISPLAY_FLAGS_KEY, resolveFlags, SERVER_FLAGS_KEY, storeDisplayFlag, storedDisplayFlags, storedServerFlags } from "./flags";
import type { DisplaySettings } from "./presets/api";
import {
  adoptServerDefaults,
  FIRST_DEFAULTS_WAIT_MS,
  forgetDisplayChoices,
  guardStage,
  PresetMemory,
  REMEMBER_DELAY_MS,
  resetDisplay,
  holdForDefaults,
  injectedPolicy,
  parseServerDefaults,
  SERVER_DEFAULTS_KEY,
  SERVER_DISPLAY_SETTINGS,
  ServerPolicy,
  serverChoices,
  startPreset,
  storedServerDefaults,
  withServerSwitch,
} from "./settings";
import { initialSafeMode, SAFE_MODE_KEY, storedSafeMode, storeSafeMode } from "./ui/safety";

const server = Object.fromEntries(fixtures.server.map((entry) => [entry.name, entry.message]));
const sent = (server["hello with defaults"] as { defaults: unknown }).defaults;
const defaults = parseServerDefaults(sent)!;

const device = { ...(sent as object), safe_mode: "device" };

class BrokenStorage {
  getItem(): string | null {
    throw new Error("blocked");
  }
  setItem(): void {
    throw new Error("blocked");
  }
  removeItem(): void {
    throw new Error("blocked");
  }
}

class MemoryStorage {
  readonly items = new Map<string, string>();
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.items.set(key, value);
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
}

describe("server defaults", () => {
  it("reads what the server sends and tidies anything odd", () => {
    expect(defaults).toEqual({ preset: "bundled:demo", mode: "timer", intervalSec: 30, favouritesOnly: true, safeMode: "always" });
    expect(parseServerDefaults({ preset: "", mode: "loop", timer_seconds: "9", safe_mode: "sometimes" })).toEqual({
      preset: null,
      mode: "manual",
      intervalSec: 60,
      favouritesOnly: false,
      safeMode: "device",
    });
    expect(parseServerDefaults(null)).toBeNull();
    expect(parseServerDefaults([1])).toBeNull();
  });

  it("keeps the last defaults for the next start and asks for a reload only when they change", () => {
    const storage = new MemoryStorage();
    expect(adoptServerDefaults(storage, null, sent)).toBe(true);
    expect(storedServerDefaults(storage)).toEqual(defaults);
    expect(adoptServerDefaults(storage, defaults, sent)).toBe(false);
    expect(adoptServerDefaults(storage, defaults, { ...(sent as object), timer_seconds: 90 })).toBe(true);
    expect(adoptServerDefaults(storage, defaults, null)).toBe(true);
    expect(storage.items.has(SERVER_DEFAULTS_KEY)).toBe(false);
    expect(adoptServerDefaults(storage, null, null)).toBe(false);
    expect(adoptServerDefaults(null, null, sent)).toBe(false);
  });

  it("lets the address beat the server default and the server default beat the built-in one", () => {
    expect(sanitizeSwitch(withServerSwitch({}, defaults))).toMatchObject({ mode: "timer", intervalSec: 30, favouritesOnly: true });
    expect(sanitizeSwitch(withServerSwitch({ mode: "track" }, defaults))).toMatchObject({ mode: "track", intervalSec: 30 });
    expect(sanitizeSwitch(withServerSwitch({}, null))).toEqual(sanitizeSwitch({}));
  });

  it("starts on the address preset, then the server's, then the built-in one", () => {
    const known = (id: string | null) => id === "bundled:demo" || id === "bundled:orbit";
    expect(startPreset("bundled:orbit", defaults, known, "bundled:x")).toBe("bundled:orbit");
    expect(startPreset(null, defaults, known, "bundled:x")).toBe("bundled:demo");
    expect(startPreset("bundled:gone", defaults, known, "bundled:x")).toBe("bundled:demo");
    expect(startPreset(null, { ...defaults, preset: "user:gone" }, known, "bundled:x")).toBe("bundled:x");
    expect(startPreset(null, null, known, "bundled:x")).toBe("bundled:x");
  });

  it("enforces Safe Mode when the server requires it and otherwise keeps the display's choice first", () => {
    const base = { available: true, url: null, stored: null, reducedMotion: true };
    expect(initialSafeMode({ ...base, server: "device" })).toBe(true);
    expect(initialSafeMode({ ...base, server: "off" })).toBe(false);
    expect(initialSafeMode({ ...base, stored: true, server: "off" })).toBe(true);
    expect(initialSafeMode({ ...base, url: false, stored: false, server: "always" })).toBe(true);
    expect(initialSafeMode({ ...base, available: false, server: "always" })).toBe(true);
    expect(initialSafeMode({ ...base, available: false, server: "device" })).toBe(false);
    expect(initialSafeMode({ ...base, url: false, server: "device" })).toBe(false);
  });
});

describe("first visit hold", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("releases once, with the first hello's defaults", () => {
    vi.useFakeTimers();
    const hellos: unknown[] = [];
    let timeouts = 0;
    const hold = holdForDefaults((received) => hellos.push(received), () => timeouts++);
    vi.advanceTimersByTime(FIRST_DEFAULTS_WAIT_MS - 1);
    expect(hold.receive(sent)).toBe(true);
    expect(hold.receive(null)).toBe(false);
    vi.advanceTimersByTime(FIRST_DEFAULTS_WAIT_MS);
    expect(hellos).toEqual([sent]);
    expect(timeouts).toBe(0);
  });

  it("gives up after the wait and leaves later hellos to the usual path", () => {
    vi.useFakeTimers();
    const hellos: unknown[] = [];
    let timeouts = 0;
    const hold = holdForDefaults((received) => hellos.push(received), () => timeouts++);
    vi.advanceTimersByTime(FIRST_DEFAULTS_WAIT_MS);
    expect(timeouts).toBe(1);
    expect(hold.receive(sent)).toBe(false);
    expect(hellos).toEqual([]);
  });

  it("starts in Safe Mode when the first hello requires it, whatever the display chose", () => {
    const required = parseServerDefaults(sent)!;
    expect(initialSafeMode({ available: true, url: false, stored: false, reducedMotion: false, server: required.safeMode })).toBe(true);
  });
});

describe("server Safe Mode policy", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const watch = (storage: ConstructorParameters<typeof ServerPolicy>[0]) => {
    const events: string[] = [];
    const policy = new ServerPolicy(storage, {
      lock: (locked) => events.push(locked ? "lock" : "unlock"),
      first: (received) => events.push(`first ${received?.safeMode ?? "none"}`),
      changed: () => events.push("changed"),
    });
    return { policy, events };
  };

  it("keeps a cached always-on policy locked from the start, whatever the flags or address say", () => {
    const storage = new MemoryStorage();
    adoptServerDefaults(storage, null, sent);
    const { policy } = watch(storage);
    expect(policy.locked).toBe(true);
    expect(initialSafeMode({ available: false, url: false, stored: false, reducedMotion: false, server: policy.locked ? "always" : "device" })).toBe(true);
  });

  it("locks Safe Mode on the first hello before revealing the stage", () => {
    vi.useFakeTimers();
    const { policy, events } = watch(new MemoryStorage());
    expect(policy.hold(() => events.push("reveal"))).toBe(true);
    policy.receive(sent);
    expect(events).toEqual(["lock", "first always", "reveal"]);
    policy.receive(sent);
    expect(events).toHaveLength(3);
  });

  it("locks Safe Mode at once when the hello comes after the wait", () => {
    vi.useFakeTimers();
    const { policy, events } = watch(new MemoryStorage());
    policy.hold(() => events.push("reveal"));
    vi.advanceTimersByTime(FIRST_DEFAULTS_WAIT_MS);
    policy.receive(sent);
    expect(events).toEqual(["reveal", "lock", "changed"]);
    expect(policy.locked).toBe(true);
  });

  it("locks Safe Mode in memory when storage throws and the hello is late", () => {
    vi.useFakeTimers();
    const { policy, events } = watch(new BrokenStorage());
    expect(policy.hold(() => events.push("reveal"))).toBe(true);
    vi.advanceTimersByTime(FIRST_DEFAULTS_WAIT_MS);
    policy.receive(sent);
    expect(events).toEqual(["reveal", "lock"]);
    expect(policy.locked).toBe(true);
    policy.receive(device);
    expect(events).toEqual(["reveal", "lock", "unlock"]);
  });

  it("does not hold a display that already knows the server policy", () => {
    const storage = new MemoryStorage();
    adoptServerDefaults(storage, null, device);
    expect(watch(storage).policy.hold(() => undefined)).toBe(false);
  });

  it("limits flashes in the Studio preview while the server requires Safe Mode", () => {
    const limits: boolean[] = [];
    const stage = { setFlashLimit: (enabled: boolean) => limits.push(enabled) };
    const hints: boolean[] = [];
    const policy = guardStage(stage, new BrokenStorage(), (locked) => hints.push(locked));
    policy.receive(sent);
    policy.receive(device);
    expect(limits).toEqual([false, true, false]);
    expect(hints).toEqual(limits);
    const cached = new MemoryStorage();
    adoptServerDefaults(cached, null, sent);
    guardStage(stage, cached);
    expect(limits.at(-1)).toBe(true);
  });
});

describe("injected server policy", () => {
  const page = (text: string | null) => ({ getElementById: (id: string) => (id === "server-policy" && text !== null ? { textContent: text } : null) }) as Pick<Document, "getElementById">;

  it("reads the policy the server put in the page and ignores anything else", () => {
    expect(injectedPolicy(page(JSON.stringify({ defaults: sent })))).toEqual({ defaults: sent });
    expect(injectedPolicy(page(JSON.stringify({ defaults: null })))).toEqual({ defaults: null });
    expect(injectedPolicy(page(null))).toBeNull();
    expect(injectedPolicy(page("{"))).toBeNull();
    expect(injectedPolicy(page("[]"))).toBeNull();
    expect(injectedPolicy(page(JSON.stringify({ defaults: null, flags: { hud: false } })))).toEqual({ defaults: null, flags: { hud: false } });
  });

  it("locks Safe Mode before the first frame without any feed and replaces a stale cache", () => {
    const storage = new MemoryStorage();
    adoptServerDefaults(storage, null, device);
    const events: string[] = [];
    const policy = new ServerPolicy(storage, { lock: (locked) => events.push(String(locked)) }, injectedPolicy(page(JSON.stringify({ defaults: sent }))));
    expect(policy.locked).toBe(true);
    expect(policy.hold(() => events.push("reveal"))).toBe(false);
    expect(storedServerDefaults(storage)).toEqual(defaults);
    expect(initialSafeMode({ available: true, url: false, stored: false, reducedMotion: false, server: policy.locked ? "always" : "device" })).toBe(true);
    policy.receive(device);
    expect(events).toEqual(["false"]);
  });

  it("does not hold when the server says it has no defaults, even without a cache", () => {
    const storage = new MemoryStorage();
    adoptServerDefaults(storage, null, sent);
    const policy = new ServerPolicy(new BrokenStorage(), { lock: () => undefined }, { defaults: null });
    expect(policy.locked).toBe(false);
    expect(policy.hold(() => undefined)).toBe(false);
    expect(new ServerPolicy(storage, { lock: () => undefined }, { defaults: null }).locked).toBe(false);
    expect(storage.items.has(SERVER_DEFAULTS_KEY)).toBe(false);
  });

  it("limits flashes in Studio from the injected policy", () => {
    const limits: boolean[] = [];
    const policy = guardStage({ setFlashLimit: (enabled) => limits.push(enabled) }, null, undefined, { defaults: sent });
    expect(limits).toEqual([true]);
    expect(policy.locked).toBe(true);
  });
});

describe("reset to server defaults", () => {
  const local = {
    "physualizer.display_id": "wall-1",
    "physualizer.player": "kitchen",
    "physualizer.onboarded": "1",
    "physualizer.token": "secret",
    "physualizer.studio.draft_clock": "7",
    "physualizer.studio.draft": "{}",
    "frontend.settings.language": "de",
  };
  const chosen = () => {
    const storage = new MemoryStorage();
    for (const [key, value] of Object.entries(local)) storage.setItem(key, value);
    adoptServerDefaults(storage, null, device);
    storage.setItem(SERVER_FLAGS_KEY, JSON.stringify({ low_power: false, studio: false }));
    storeSafeMode(storage, false);
    storeDisplayFlag(storage, "low_power", true);
    return storage;
  };
  const display: DisplaySettings = { mode: "timer", timer_seconds: 30, favourites_only: true, sync_offset_ms: -40, last_preset_id: "bundled:demo", player_id: "kitchen" };
  const sources = {
    defaults: parseServerDefaults(device),
    locked: false,
    display,
    url: { safe: null, preset: null, switching: {} },
    safeAvailable: true,
    reducedMotion: true,
    random: false,
  };

  it("asks the server to forget only the switching and start preset choices", () => {
    expect(SERVER_DISPLAY_SETTINGS).toEqual(fixtures.client.find((entry) => entry.name === "display reset")!.message.settings);
    expect(SERVER_DISPLAY_SETTINGS).not.toContain("sync_offset_ms");
    expect(SERVER_DISPLAY_SETTINGS).not.toContain("player_id");
  });

  it("clears this display's Safe Mode and flag choices and keeps everything else", () => {
    const storage = chosen();
    expect(resolveFlags(storedServerFlags(storage), storedDisplayFlags(storage)).enabled("low_power")).toBe(true);
    expect(forgetDisplayChoices(storage)).toBe(true);
    expect(storedSafeMode(storage)).toBeNull();
    expect(storage.items.has(SAFE_MODE_KEY)).toBe(false);
    expect(storage.items.has(DISPLAY_FLAGS_KEY)).toBe(false);
    expect(resolveFlags(storedServerFlags(storage), storedDisplayFlags(storage)).enabled("low_power")).toBe(false);
    for (const [key, value] of Object.entries(local)) expect(storage.getItem(key)).toBe(value);
    expect(storedServerDefaults(storage)).toEqual(parseServerDefaults(device));
    expect(storedServerFlags(storage)).toEqual({ low_power: false, studio: false });
  });

  it("reports when the browser will not forget", () => {
    expect(forgetDisplayChoices(null)).toBe(false);
    expect(forgetDisplayChoices(new BrokenStorage())).toBe(false);
  });

  it("applies the server values at once", () => {
    expect(serverChoices(sources)).toEqual({
      safe: true,
      switching: sanitizeSwitch({ mode: "timer", intervalSec: 30, random: false, favouritesOnly: true }),
      preset: "bundled:demo",
    });
    expect(serverChoices({ ...sources, defaults: parseServerDefaults({ ...device, safe_mode: "off" }) }).safe).toBe(false);
    expect(serverChoices({ ...sources, display: null })).toEqual({
      safe: true,
      switching: sanitizeSwitch({ mode: "timer", intervalSec: 30, random: false, favouritesOnly: true }),
      preset: "bundled:demo",
    });
    expect(serverChoices({ ...sources, defaults: null, display: null })).toEqual({
      safe: true,
      switching: sanitizeSwitch({ random: false }),
      preset: null,
    });
  });

  it("still lets the address win", () => {
    const url = { safe: false, preset: "bundled:orbit", switching: { mode: "track" } };
    expect(serverChoices({ ...sources, url })).toEqual({ safe: false, switching: null, preset: null });
  });

  it("keeps Safe Mode on when the server requires it, whatever else says otherwise", () => {
    const off = { ...sources, defaults: parseServerDefaults(sent), url: { ...sources.url, safe: false }, reducedMotion: false };
    expect(serverChoices(off).safe).toBe(true);
    expect(serverChoices({ ...off, defaults: null, locked: true }).safe).toBe(true);
    expect(serverChoices({ ...off, locked: true, safeAvailable: false }).safe).toBe(true);
  });
});

describe("resetting a display", () => {
  afterEach(() => vi.useRealTimers());

  const display: DisplaySettings = { mode: "timer", timer_seconds: 30, favourites_only: true, sync_offset_ms: 0, last_preset_id: "bundled:demo", player_id: null };
  const sources = (settings: DisplaySettings | null) => ({
    defaults: parseServerDefaults(sent),
    locked: true,
    display: settings,
    url: { safe: false, preset: null, switching: {} },
    safeAvailable: true,
    reducedMotion: false,
    random: true,
  });

  it("remembers a picked preset once, after a pause", () => {
    vi.useFakeTimers();
    const saved: string[] = [];
    const memory = new PresetMemory((id) => saved.push(id));
    memory.remember("bundled:a");
    memory.remember("bundled:b");
    vi.advanceTimersByTime(REMEMBER_DELAY_MS);
    expect(saved).toEqual(["bundled:b"]);
    expect(memory.pending).toBe(false);
  });

  it("drops a pending save so the reset is not undone, then applies the server's choices", async () => {
    vi.useFakeTimers();
    const saved: string[] = [];
    const memory = new PresetMemory((id) => saved.push(id));
    memory.remember("bundled:picked");
    const storage = new MemoryStorage();
    storeSafeMode(storage, false);
    const applied: unknown[] = [];
    const order: string[] = [];
    const choices = await resetDisplay({
      memory,
      server: () => {
        order.push(memory.pending ? "server while pending" : "server");
        return Promise.resolve(display);
      },
      storage,
      storageError: "blocked",
      sources,
      apply: (next) => applied.push(next),
    });
    vi.advanceTimersByTime(REMEMBER_DELAY_MS * 2);
    expect(order).toEqual(["server"]);
    expect(saved).toEqual([]);
    expect(storedSafeMode(storage)).toBeNull();
    expect(choices).toEqual({ safe: true, switching: sanitizeSwitch({ mode: "timer", intervalSec: 30, random: true, favouritesOnly: true }), preset: "bundled:demo" });
    expect(applied).toEqual([choices]);
  });

  it("saves no preset picked while a slow reset is in flight and remembers again after it", async () => {
    vi.useFakeTimers();
    const saved: string[] = [];
    const memory = new PresetMemory((id) => saved.push(id));
    let answer: (value: DisplaySettings) => void = () => undefined;
    const reset = resetDisplay({
      memory,
      server: () => new Promise<DisplaySettings>((resolve) => (answer = resolve)),
      storage: new MemoryStorage(),
      storageError: "blocked",
      sources,
      apply: () => undefined,
    });
    memory.remember("bundled:auto");
    vi.advanceTimersByTime(REMEMBER_DELAY_MS * 3);
    answer(display);
    await reset;
    vi.advanceTimersByTime(REMEMBER_DELAY_MS * 2);
    expect(saved).toEqual([]);
    memory.remember("bundled:later");
    vi.advanceTimersByTime(REMEMBER_DELAY_MS);
    expect(saved).toEqual(["bundled:later"]);
  });

  it("keeps local choices when the server refuses and says when the browser refuses", async () => {
    const storage = new MemoryStorage();
    storeSafeMode(storage, false);
    const memory = new PresetMemory(() => undefined);
    const apply = vi.fn();
    const refused = resetDisplay({ memory, server: () => Promise.reject(new Error("offline")), storage, storageError: "blocked", sources, apply });
    await expect(refused).rejects.toThrow("offline");
    expect(storedSafeMode(storage)).toBe(false);
    const blocked = resetDisplay({ memory, server: null, storage: new BrokenStorage(), storageError: "blocked", sources, apply });
    await expect(blocked).rejects.toThrow("blocked");
    expect(apply).not.toHaveBeenCalled();
  });

  it("keeps Safe Mode on without a preset store when the server requires it", async () => {
    const choices = await resetDisplay({ memory: new PresetMemory(() => undefined), server: null, storage: new MemoryStorage(), storageError: "blocked", sources, apply: () => undefined });
    expect(choices.safe).toBe(true);
    expect(choices.preset).toBe("bundled:demo");
  });
});
