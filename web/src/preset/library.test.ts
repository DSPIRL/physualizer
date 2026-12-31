import { describe, expect, it } from "vitest";
import orbit from "../../../providers/physualizer/presets/orbit.physualizer.json";
import type { PresetList, PresetRecord, PresetSummary } from "../presets/api";
import { validatePreset } from "./format";
import { entryFromRecord, PresetLibrary, switchFromDisplay, type LibraryApi } from "./library";
import { DEFAULT_SWITCH } from "./policy";
import type { PresetEntry } from "./runtime";

function summary(id: string, updated: number, name = id): PresetSummary {
  return {
    id,
    source: id.startsWith("bundled:") ? "bundled" : "user",
    meta: { name },
    owner: null,
    created: 1,
    updated,
    editable: true,
    favourite: false,
  };
}

function body(name: string): Record<string, unknown> {
  return { ...structuredClone(orbit), meta: { ...orbit.meta, name } };
}

class FakeApi implements LibraryApi {
  gets: string[] = [];
  constructor(
    public presets: PresetSummary[],
    public bodies: Map<string, Record<string, unknown>>,
    public favourites: string[] = [],
  ) {}

  list(): Promise<PresetList> {
    return Promise.resolve({ presets: this.presets, favourites: this.favourites });
  }

  get(id: string): Promise<PresetRecord> {
    this.gets.push(id);
    const found = this.presets.find((p) => p.id === id);
    const preset = this.bodies.get(id);
    if (!found || !preset) return Promise.reject(new Error(`missing ${id}`));
    return Promise.resolve({ ...found, preset });
  }
}

const parsed = validatePreset(orbit);
if (!parsed.ok) throw new Error("orbit is invalid");
const bundled: PresetEntry[] = [{ id: "bundled:orbit", bundled: true, preset: parsed.preset }];

describe("entryFromRecord", () => {
  it("validates a stored preset as a user entry", () => {
    const result = entryFromRecord({ ...summary("user:a", 1), preset: body("Mine") });
    expect(result.ok && result.entry).toMatchObject({ id: "user:a", bundled: false, preset: { meta: { name: "Mine" } } });
  });

  it("reports why a stored preset cannot run", () => {
    const result = entryFromRecord({ ...summary("user:a", 1), preset: { format: 1, meta: { name: "Bad" }, layers: 3 } });
    expect(result.ok).toBe(false);
  });
});

describe("PresetLibrary", () => {
  it("follows edit permission changes on unchanged presets in both directions", async () => {
    const library = new PresetLibrary(bundled);
    const api = new FakeApi([summary("user:a", 1, "Alpha")], new Map([["user:a", body("Alpha")]]));
    await library.sync(api);
    expect(library.editable("user:a")).toBe(true);
    api.presets = [{ ...summary("user:a", 1, "Alpha"), editable: false }];
    await library.sync(api);
    expect(library.editable("user:a")).toBe(false);
    api.presets = [summary("user:a", 1, "Alpha")];
    await library.sync(api);
    expect(library.editable("user:a")).toBe(true);
    expect(api.gets).toEqual(["user:a"]);
  });

  it("remembers which user presets this display may edit", async () => {
    const library = new PresetLibrary(bundled);
    const shared = { ...summary("user:shared", 1, "Shared"), editable: false };
    const api = new FakeApi([summary("user:mine", 1, "Mine"), shared], new Map([["user:mine", body("Mine")], ["user:shared", body("Shared")]]));
    await library.sync(api);
    expect(library.editable("user:mine")).toBe(true);
    expect(library.editable("user:shared")).toBe(false);
    expect(library.editable("bundled:orbit")).toBe(false);
  });

  it("adds the server's valid user presets after the bundled ones", async () => {
    let changes = 0;
    const library = new PresetLibrary(bundled, () => changes++);
    const api = new FakeApi(
      [summary("bundled:orbit", 0), summary("user:b", 1, "Zed"), summary("user:a", 1, "Alpha"), summary("user:bad", 1)],
      new Map([
        ["user:a", body("Alpha")],
        ["user:b", body("Zed")],
        ["user:bad", { format: 1, meta: { name: "Bad" }, layers: 3 }],
      ]),
      ["user:a"],
    );
    await library.sync(api);
    expect(library.entries.map((e) => e.id)).toEqual(["bundled:orbit", "user:a", "user:b"]);
    expect([...library.problems.keys()]).toEqual(["user:bad"]);
    expect([...library.favourites]).toEqual(["user:a"]);
    expect(api.gets).not.toContain("bundled:orbit");
    expect(changes).toBe(1);
  });

  it("refetches only changed presets and drops removed ones", async () => {
    const library = new PresetLibrary(bundled);
    const api = new FakeApi([summary("user:a", 1), summary("user:b", 1)], new Map([["user:a", body("A")], ["user:b", body("B")]]));
    await library.sync(api);
    api.gets = [];
    api.presets = [summary("user:a", 2)];
    api.bodies.set("user:a", body("A2"));
    await library.sync(api);
    expect(api.gets).toEqual(["user:a"]);
    expect(library.entries.map((e) => e.preset.meta.name)).toEqual(["Orbit", "A2"]);
  });

  it("refreshes a saved user preset and removes a deleted one", async () => {
    const library = new PresetLibrary(bundled);
    const api = new FakeApi([summary("user:a", 1)], new Map([["user:a", body("A")]]));
    await library.refresh(api, "user:a");
    await library.refresh(api, "bundled:orbit");
    expect(api.gets).toEqual(["user:a"]);
    expect(library.find("user:a")?.preset.meta.name).toBe("A");
    library.remove("user:a");
    expect(library.find("user:a")).toBeUndefined();
  });

  it("does not bring back a preset deleted while it was loading", async () => {
    const api = new FakeApi([summary("user:a", 1)], new Map([["user:a", body("A")]]));
    const library = new PresetLibrary(bundled);
    const refreshing = library.refresh(api, "user:a");
    library.remove("user:a");
    await refreshing;
    expect(library.find("user:a")).toBeUndefined();
  });

  it("fetches changed presets a few at a time", async () => {
    const presets = Array.from({ length: 12 }, (_, i) => summary(`user:p${i}`, 1));
    const api = new FakeApi(presets, new Map(presets.map((p) => [p.id, body(p.id)])));
    let active = 0;
    let peak = 0;
    const get = api.get.bind(api);
    api.get = async (id) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return get(id);
    };
    const library = new PresetLibrary(bundled);
    await library.sync(api);
    expect(api.gets).toHaveLength(12);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it("keeps the result of the latest sync only", async () => {
    const library = new PresetLibrary(bundled);
    const slow = new FakeApi([summary("user:old", 1)], new Map([["user:old", body("Old")]]));
    const fast = new FakeApi([summary("user:new", 1)], new Map([["user:new", body("New")]]));
    await Promise.all([library.sync(slow), library.sync(fast)]);
    expect(library.entries.map((e) => e.id)).toEqual(["bundled:orbit", "user:new"]);
  });
});

describe("switchFromDisplay", () => {
  it("maps stored display settings to a switch policy", () => {
    const settings = switchFromDisplay(
      { mode: "timer", timer_seconds: 2, favourites_only: true, sync_offset_ms: 0, last_preset_id: null, player_id: null },
      DEFAULT_SWITCH,
    );
    expect(settings).toEqual({ mode: "timer", intervalSec: 5, random: true, favouritesOnly: true });
  });
});
