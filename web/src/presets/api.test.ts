import { describe, expect, it } from "vitest";
import fixtures from "../../../tests/fixtures/protocol_v1.json";
import type { RequestType } from "../feed/protocol";
import {
  MAX_PRESET_BYTES,
  PresetApi,
  PresetError,
  type Requester,
  SUPPORTED_FORMAT,
  checkPreset,
  type DisplaySettings,
  displayId,
  exportFilename,
  exportPreset,
  parseList,
  readPresetFile,
} from "./api";

const server = Object.fromEntries(fixtures.server.map((entry) => [entry.name, entry.message])) as Record<
  string,
  { data?: unknown }
>;
const client = Object.fromEntries(fixtures.client.map((entry) => [entry.name, entry.message])) as Record<
  string,
  Record<string, unknown>
>;

class FakeRequester implements Requester {
  calls: [RequestType, Record<string, unknown>][] = [];
  constructor(private readonly reply: (type: RequestType) => unknown) {}

  request(type: RequestType, fields: Readonly<Record<string, unknown>> = {}): Promise<unknown> {
    this.calls.push([type, { ...fields }]);
    try {
      return Promise.resolve(this.reply(type));
    } catch (error) {
      return Promise.reject(error);
    }
  }
}

const replies: Partial<Record<RequestType, unknown>> = {
  "presets/list": server["result list"]!.data,
  "presets/get": server["result get"]!.data,
  "presets/save": server["result save"]!.data,
  "presets/delete": server["result delete"]!.data,
  "favourites/set": server["result favourites"]!.data,
  "display/get": server["result display"]!.data,
  "display/set": server["result display"]!.data,
  "display/reset": server["result display"]!.data,
};

function api() {
  const requester = new FakeRequester((type) => replies[type]);
  return { requester, api: new PresetApi(requester) };
}

async function rejection(promise: Promise<unknown>): Promise<PresetError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PresetError);
    return error as PresetError;
  }
  throw new Error("expected a rejection");
}

describe("preset structure", () => {
  it("supports the fixtures' format", () => {
    expect(SUPPORTED_FORMAT).toBe(fixtures.presets.supported_format);
    expect(MAX_PRESET_BYTES).toBe(fixtures.presets.max_bytes);
  });

  for (const entry of fixtures.presets.valid) {
    it(`accepts ${entry.name}`, () => {
      expect(checkPreset(entry.preset)).toEqual(entry.meta);
    });
  }

  it("keeps the description for the preset picker", () => {
    expect(checkPreset({ format: 1, meta: { name: "A", description: "Calm rings" } }).description).toBe("Calm rings");
    expect(() => checkPreset({ format: 1, meta: { name: "A", description: 3 } })).toThrow(PresetError);
    expect(() => checkPreset({ format: 1, meta: { name: "A", description: "x".repeat(2_001) } })).toThrow(PresetError);
  });

  for (const entry of fixtures.presets.invalid) {
    it(`refuses ${entry.name}`, () => {
      expect(() => checkPreset(entry.preset)).toThrow(PresetError);
      try {
        checkPreset(entry.preset);
      } catch (error) {
        expect((error as PresetError).code).toBe(entry.code);
      }
    });
  }
});

describe("PresetApi", () => {
  it("sends the fixtures' requests and reads their results", async () => {
    const { api: presets, requester } = api();
    const list = await presets.list();
    expect(list.presets.map((p) => [p.id, p.source, p.editable])).toEqual([
      ["bundled:demo", "bundled", false],
      ["user:0123456789abcdef0123456789abcdef", "user", true],
    ]);
    expect(list.favourites).toEqual(["bundled:demo"]);
    expect((await presets.get("bundled:demo")).preset).toEqual({ format: 1, meta: list.presets[0]!.meta });
    const preset = client["presets create"]!["preset"] as Record<string, unknown>;
    expect((await presets.save(preset)).owner?.name).toBe("Ada");
    await presets.save(preset, "user:0123456789abcdef0123456789abcdef");
    await presets.delete("user:0123456789abcdef0123456789abcdef");
    expect(await presets.setFavourite("bundled:demo", true)).toEqual(["bundled:demo"]);
    expect(await presets.getDisplay("wall-1")).toMatchObject({ mode: "timer", sync_offset_ms: -40 });
    await presets.setDisplay("wall-1", client["display set"]!["settings"] as object);
    expect(await presets.resetDisplay("wall-1", client["display reset"]!["settings"] as (keyof DisplaySettings)[])).toMatchObject({ mode: "timer" });
    const strip = (name: string) => {
      const { type: _, id: __, ...fields } = client[name]!;
      return fields;
    };
    expect(requester.calls).toEqual([
      ["presets/list", {}],
      ["presets/get", strip("presets get")],
      ["presets/save", strip("presets create")],
      ["presets/save", strip("presets update")],
      ["presets/delete", strip("presets delete")],
      ["favourites/set", strip("favourites set")],
      ["display/get", strip("display get")],
      ["display/set", strip("display set")],
      ["display/reset", strip("display reset")],
    ]);
  });

  it("refuses to send what the server would refuse", async () => {
    const { api: presets, requester } = api();
    expect((await rejection(presets.save({ format: 2, meta: { name: "x" } }))).code).toBe("unsupported_format");
    const big = { format: 1, meta: { name: "x" }, blob: "x".repeat(MAX_PRESET_BYTES) };
    expect((await rejection(presets.save(big))).code).toBe("too_large");
    expect(requester.calls).toEqual([]);
  });

  it("turns request failures into preset errors with their code", async () => {
    const failing = new PresetApi(
      new FakeRequester(() => {
        throw Object.assign(new Error("Saving to the server failed; nothing was saved"), { code: "storage" });
      }),
    );
    const error = await rejection(failing.save({ format: 1, meta: { name: "x" } }));
    expect(error.code).toBe("storage");
    expect(error.message).toContain("nothing was saved");
  });

  it("refuses malformed results", async () => {
    const odd = new PresetApi(new FakeRequester(() => ({ presets: [{ id: 1 }] })));
    expect((await rejection(odd.list())).code).toBe("bad_response");
    expect(() => parseList({ presets: [], favourites: "x" })).toThrow(PresetError);
  });

  it("imports a file through an optional validator", async () => {
    const { api: presets, requester } = api();
    const file = new Blob([JSON.stringify({ format: 1, meta: { name: "Imported" } })]);
    await presets.import(file);
    expect(requester.calls.at(-1)).toEqual(["presets/save", { preset: { format: 1, meta: { name: "Imported" } } }]);
    const refuse = () => {
      throw new PresetError("invalid_preset", "no layers");
    };
    expect((await rejection(presets.import(file, refuse))).message).toBe("no layers");
    expect((await rejection(readPresetFile(new Blob(["{nope"])))).code).toBe("invalid_preset");
    expect((await rejection(readPresetFile(new Blob(["x".repeat(MAX_PRESET_BYTES + 1)])))).code).toBe("too_large");
  });

  it("exports a named file without tokens or user ids", async () => {
    const { api: presets } = api();
    const exported = await presets.export("bundled:demo");
    expect(exported.filename).toBe("demo.physualizer.json");
    const leaky = {
      format: 1,
      token: "TOKEN",
      owner_id: "u1",
      meta: { name: "Ünïcode Tunnel!", author: "Ada", user_id: "u1", owner: { id: "u1" } },
      layers: { background: {} },
    };
    const file = exportPreset(leaky);
    expect(file.filename).toBe("unicode-tunnel.physualizer.json");
    const text = await file.blob.text();
    expect(text).not.toContain("TOKEN");
    expect(text).not.toContain("u1");
    expect(JSON.parse(text)).toEqual({ format: 1, meta: { name: "Ünïcode Tunnel!", author: "Ada" }, layers: { background: {} } });
    expect(exportFilename("!!!")).toBe("preset.physualizer.json");
  });
});

describe("displayId", () => {
  it("keeps one id per device", () => {
    const items = new Map<string, string>();
    const storage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
    const first = displayId(storage, () => "abc-1");
    expect(first).toBe("abc-1");
    expect(displayId(storage, () => "other")).toBe("abc-1");
    expect(displayId(null, () => "fresh")).toBe("fresh");
    items.set("physualizer.display_id", "bad id!");
    expect(displayId(storage, () => "abc-2")).toBe("abc-2");
  });
});
