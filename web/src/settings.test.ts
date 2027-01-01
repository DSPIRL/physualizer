import { afterEach, describe, expect, it, vi } from "vitest";
import fixtures from "../../tests/fixtures/protocol_v1.json";
import { sanitizeSwitch } from "./preset/policy";
import { adoptServerDefaults, FIRST_DEFAULTS_WAIT_MS, holdForDefaults, parseServerDefaults, SERVER_DEFAULTS_KEY, startPreset, storedServerDefaults, withServerSwitch } from "./settings";
import { initialSafeMode } from "./ui/safety";

const server = Object.fromEntries(fixtures.server.map((entry) => [entry.name, entry.message]));
const sent = (server["hello with defaults"] as { defaults: unknown }).defaults;
const defaults = parseServerDefaults(sent)!;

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
