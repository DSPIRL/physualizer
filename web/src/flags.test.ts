import { describe, expect, it } from "vitest";
import { adoptServerFlags, injectedServerFlags, parseFlagParam, resolveFlags, resolveValues, SERVER_FLAGS_KEY, storeDisplayFlag, storedDisplayFlags, storedServerFlags } from "./flags";
import { forgetDisplayChoices } from "./settings";

describe("parseFlagParam", () => {
  it("reads enabled and disabled flags", () => {
    expect(parseFlagParam("debug_hud, -feed_milkdrop,,")).toEqual({
      debug_hud: true,
      feed_milkdrop: false,
    });
  });

  it("returns nothing for a missing parameter", () => {
    expect(parseFlagParam(null)).toEqual({});
  });
});

describe("resolveFlags", () => {
  it("uses defaults without overrides", () => {
    const flags = resolveFlags();
    expect(flags.enabled("feed_physualizer")).toBe(true);
    expect(flags.enabled("feed_milkdrop")).toBe(false);
    expect(flags.enabled("debug_hud")).toBe(false);
  });

  it("applies later layers over earlier ones", () => {
    const flags = resolveFlags({ debug_hud: true }, { debug_hud: false });
    expect(flags.enabled("debug_hud")).toBe(false);
  });

  it("keeps low power off by default and lets a display turn it on through the flags parameter", () => {
    expect(resolveFlags().enabled("low_power")).toBe(false);
    expect(resolveFlags(parseFlagParam("low_power")).enabled("low_power")).toBe(true);
    expect(resolveFlags({ low_power: true }, parseFlagParam("-low_power")).enabled("low_power")).toBe(false);
  });

  it("ignores unknown flags", () => {
    const flags = resolveFlags({ nonsense: true });
    expect(Object.keys(flags.values)).not.toContain("nonsense");
  });
});

describe("resolveValues", () => {
  const definitions = {
    base: { default: false, description: "" },
    child: { default: true, dependsOn: ["base"], description: "" },
    grandchild: { default: true, dependsOn: ["child"], description: "" },
  };

  it("turns off flags whose dependencies are off, transitively", () => {
    expect(resolveValues(definitions, [])).toEqual({
      base: false,
      child: false,
      grandchild: false,
    });
  });

  it("keeps dependent flags when their dependencies are on", () => {
    expect(resolveValues(definitions, [{ base: true }])).toEqual({
      base: true,
      child: true,
      grandchild: true,
    });
  });
});

describe("server flags", () => {
  const memory = () => {
    const items = new Map<string, string>();
    return { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value) };
  };

  it("apply beneath the address parameter", () => {
    const storage = memory();
    storage.setItem(SERVER_FLAGS_KEY, JSON.stringify({ debug_hud: true, particles: false, unknown: true, hud: "on" }));
    const server = storedServerFlags(storage);
    expect(server).toEqual({ debug_hud: true, particles: false });
    const flags = resolveFlags(server, parseFlagParam("-debug_hud"));
    expect(flags.enabled("debug_hud")).toBe(false);
    expect(flags.enabled("particles")).toBe(false);
  });

  it("ask for a reload only when they change what the display runs", () => {
    const storage = memory();
    const url = parseFlagParam("debug_hud");
    const applied = resolveFlags(storedServerFlags(storage), url);
    expect(adoptServerFlags(storage, applied, url, { debug_hud: false })).toBe(false);
    expect(adoptServerFlags(storage, applied, url, { particles: false, future_flag: true })).toBe(true);
    expect(storedServerFlags(storage)).toEqual({ particles: false });
    const reloaded = resolveFlags(storedServerFlags(storage), url);
    expect(adoptServerFlags(storage, reloaded, url, { particles: false })).toBe(false);
  });

  it("sit beneath a per-display override such as low power", () => {
    const storage = memory();
    expect(storeDisplayFlag(storage, "low_power", true)).toBe(true);
    const display = storedDisplayFlags(storage);
    expect(display).toEqual({ low_power: true });
    const applied = resolveFlags({ low_power: false }, display, {});
    expect(applied.enabled("low_power")).toBe(true);
    expect(adoptServerFlags(storage, applied, {}, { low_power: false }, display)).toBe(false);
    expect(resolveFlags({}, display, parseFlagParam("-low_power")).enabled("low_power")).toBe(false);
    expect(storeDisplayFlag(null, "low_power", true)).toBe(false);
  });

  it("come from the served page first, even where nothing can be kept", () => {
    const storage = memory();
    storage.setItem(SERVER_FLAGS_KEY, JSON.stringify({ particles: false }));
    expect(injectedServerFlags(storage, undefined)).toEqual({ particles: false });
    expect(injectedServerFlags(storage, { app_audio: false, future_flag: true })).toEqual({ app_audio: false });
    expect(storedServerFlags(storage)).toEqual({ app_audio: false });
    expect(injectedServerFlags(null, { hud: false })).toEqual({ hud: false });
    const throwing = { getItem: () => null, setItem: () => { throw new Error("denied"); } };
    expect(injectedServerFlags(throwing, { hud: false })).toEqual({ hud: false });
    expect(resolveFlags(injectedServerFlags(null, { frame_feed: false })).enabled("frame_polling")).toBe(false);
  });

  it("never ask for a reload when they cannot be kept", () => {
    const applied = resolveFlags();
    expect(adoptServerFlags(null, applied, {}, { particles: false })).toBe(false);
    const broken = { getItem: () => null, setItem: () => undefined };
    expect(adoptServerFlags(broken, applied, {}, { particles: false })).toBe(false);
    const throwing = { getItem: () => { throw new Error("denied"); }, setItem: () => undefined };
    expect(storedServerFlags(throwing)).toEqual({});
  });
});

describe("reset to server defaults", () => {
  it("is only offered with server defaults and the controls", () => {
    expect(resolveFlags().enabled("settings_reset")).toBe(true);
    expect(resolveFlags({ server_defaults: false }).enabled("settings_reset")).toBe(false);
    expect(resolveFlags({ hud: false }).enabled("settings_reset")).toBe(false);
  });

  it("lets a later server change to low power through once the display's own choice is gone", () => {
    const items = new Map<string, string>();
    const storage = {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    };
    storeDisplayFlag(storage, "low_power", true);
    const atLoad = storedDisplayFlags(storage);
    const applied = resolveFlags(storedServerFlags(storage), atLoad);
    expect(applied.enabled("low_power")).toBe(true);
    expect(forgetDisplayChoices(storage)).toBe(true);
    expect(adoptServerFlags(storage, applied, {}, { low_power: false }, atLoad)).toBe(false);
    expect(adoptServerFlags(storage, applied, {}, { low_power: false }, storedDisplayFlags(storage))).toBe(true);
  });
});
