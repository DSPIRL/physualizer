import { describe, expect, it } from "vitest";
import { paramNumbers } from "../preset/bindings";
import { BUNDLED } from "../preset/bundled";
import { type Preset, validatePreset } from "../preset/format";
import { checkPreset } from "../presets/api";
import {
  bundledShaderSet,
  copyName,
  defaultStep,
  hexToRgb,
  ParamModel,
  paramControls,
  rgbToHex,
  sanitizeValue,
  savedCopy,
  usesOnlyBundledShaders,
} from "./customizerModel";

const preset: Preset = {
  format: 1,
  meta: { name: "Sample", author: "Someone", licence: "CC0-1.0", intensity: "chill" },
  params: {
    size: { type: "number", default: 0.5, min: 0, max: 1, step: 0.1, label: "Size" },
    wide: { type: "number", default: 10, min: 0, max: 200 },
    tint: { type: "colour", default: [1, 0.5, 0], label: "Tint" },
    face: { type: "boolean", default: true, label: "Face" },
    mode: { type: "choice", options: ["a", "b", "c"], default: "b", label: "Mode" },
  },
  layers: { scene: { elements: [] } },
};

describe("param controls", () => {
  it("lists one control per declared param with its type and range", () => {
    const controls = paramControls(preset);
    expect(controls.map((c) => [c.id, c.type, c.label])).toEqual([
      ["size", "number", "Size"],
      ["wide", "number", "wide"],
      ["tint", "colour", "Tint"],
      ["face", "boolean", "Face"],
      ["mode", "choice", "Mode"],
    ]);
    expect(controls[0]).toMatchObject({ min: 0, max: 1, step: 0.1, default: 0.5 });
    expect(controls[1]).toMatchObject({ step: 1 });
    expect(controls[4]).toMatchObject({ options: ["a", "b", "c"], default: "b" });
  });

  it("has no controls for a preset without params", () => {
    expect(paramControls({ ...preset, params: undefined } as unknown as Preset)).toEqual([]);
  });

  it("picks a step of about a hundredth of the range", () => {
    expect(defaultStep(0, 1)).toBe(0.01);
    expect(defaultStep(0, 200)).toBe(1);
    expect(defaultStep(5, 5)).toBe(1);
  });

  it("clamps and snaps numbers, and keeps invalid input at the default", () => {
    const [size] = paramControls(preset);
    if (!size) throw new Error("no control");
    expect(sanitizeValue(size, 0.43)).toBe(0.4);
    expect(sanitizeValue(size, 7)).toBe(1);
    expect(sanitizeValue(size, -3)).toBe(0);
    expect(sanitizeValue(size, "0.7")).toBe(0.7);
    expect(sanitizeValue(size, Number.NaN)).toBe(0.5);
    expect(sanitizeValue(size, "x")).toBe(0.5);
  });

  it("accepts only declared choices and real booleans", () => {
    const controls = paramControls(preset);
    const face = controls[3];
    const mode = controls[4];
    if (!face || !mode) throw new Error("no control");
    expect(sanitizeValue(mode, "c")).toBe("c");
    expect(sanitizeValue(mode, "z")).toBe("b");
    expect(sanitizeValue(face, false)).toBe(false);
    expect(sanitizeValue(face, "false")).toBe(true);
  });

  it("maps colour pickers to 0–1 RGB lists and back", () => {
    expect(rgbToHex([1, 0.5, 0])).toBe("#ff8000");
    expect(rgbToHex([2, -1, 0.2])).toBe("#ff0033");
    expect(hexToRgb("#ff8000")).toEqual([1, 0.502, 0]);
    expect(hexToRgb("00ff00")).toEqual([0, 1, 0]);
    expect(hexToRgb("#zzz")).toBeNull();
    const tint = paramControls(preset)[2];
    if (!tint) throw new Error("no control");
    expect(sanitizeValue(tint, "#0000ff")).toEqual([0, 0, 1]);
    expect(sanitizeValue(tint, [2, 0.5, -1])).toEqual([1, 0.5, 0]);
    expect(sanitizeValue(tint, [1, 2])).toEqual([1, 0.5, 0]);
  });
});

describe("param model", () => {
  it("starts at the defaults, tracks changes and resets", () => {
    const model = new ParamModel(preset);
    expect(model.values).toEqual({ size: 0.5, wide: 10, tint: [1, 0.5, 0], face: true, mode: "b" });
    expect(model.changed).toBe(false);
    expect(model.set("size", 0.8)).toBe(0.8);
    expect(model.set("tint", "#000000")).toEqual([0, 0, 0]);
    expect(model.set("missing", 1)).toBeNull();
    expect(model.changed).toBe(true);
    expect(model.values).toMatchObject({ size: 0.8, tint: [0, 0, 0] });
    model.reset();
    expect(model.changed).toBe(false);
    expect(model.get("size")).toBe(0.5);
  });

  it("produces values the runtime accepts", () => {
    const model = new ParamModel(preset);
    model.set("mode", "c");
    model.set("face", false);
    const numbers = paramNumbers(preset, model.values);
    expect(numbers.get("mode")).toBe(2);
    expect(numbers.get("face")).toBe(0);
  });
});

describe("save as", () => {
  it("copies the preset with the chosen values as new defaults and a new name", () => {
    const copy = savedCopy(preset, { size: 0.9, tint: [0, 0, 1], face: false, mode: "a" }, "  Mine  ");
    expect(copy.meta).toEqual({ ...preset.meta, name: "Mine" });
    expect(copy.params?.["size"]).toEqual({ ...preset.params?.["size"], default: 0.9 });
    expect(copy.params?.["wide"]).toEqual(preset.params?.["wide"]);
    expect(copy.params?.["tint"]).toMatchObject({ default: [0, 0, 1] });
    expect(copy.params?.["face"]).toMatchObject({ default: false });
    expect(copy.params?.["mode"]).toMatchObject({ default: "a" });
    expect(copy.layers).toEqual(preset.layers);
    expect(copy.layers).not.toBe(preset.layers);
    expect(preset.params?.["size"]).toMatchObject({ default: 0.5 });
  });

  it("ignores values that do not fit the declaration", () => {
    const copy = savedCopy(preset, { size: 5, mode: "zzz", face: "yes" }, "Copy");
    expect(copy.params?.["size"]).toMatchObject({ default: 1 });
    expect(copy.params?.["mode"]).toMatchObject({ default: "b" });
    expect(copy.params?.["face"]).toMatchObject({ default: true });
  });

  it("produces a valid preset the store accepts for every bundled preset", () => {
    for (const entry of BUNDLED.entries) {
      const model = new ParamModel(entry.preset);
      for (const control of model.controls) if (control.type === "boolean") model.set(control.id, !control.default);
      const copy = savedCopy(entry.preset, model.values, copyName(entry.preset.meta.name, (n) => `${n} (custom)`));
      const result = validatePreset(JSON.parse(JSON.stringify(copy)));
      expect(result.ok, entry.id).toBe(true);
      expect(checkPreset(copy).name).toBe(`${entry.preset.meta.name} (custom)`);
    }
  });

  it("keeps the copy name within the store's limit", () => {
    expect(copyName("x".repeat(200), (n) => `${n} (custom)`)).toHaveLength(120);
  });

  it("trusts a copy's shaders only when every one is a bundled shader", () => {
    const bundled = bundledShaderSet(BUNDLED.entries);
    const withShaders = BUNDLED.entries.find((e) => e.preset.layers.background?.shader);
    if (!withShaders) throw new Error("no bundled preset with shaders");
    const copy = { id: "user:x", bundled: false, preset: savedCopy(withShaders.preset, {}, "Copy") };
    expect(usesOnlyBundledShaders(copy, bundled)).toBe(true);
    const background = withShaders.preset.layers.background;
    if (!background) throw new Error("no background");
    const edited = {
      ...copy,
      preset: { ...copy.preset, layers: { ...copy.preset.layers, background: { ...background, shader: `${background.shader}\n` } } },
    };
    expect(usesOnlyBundledShaders(edited, bundled)).toBe(false);
    expect(usesOnlyBundledShaders({ ...copy, preset }, bundled)).toBe(false);
  });
});

describe("session values", () => {
  it("loads saved values, marks modified controls and resets one at a time", () => {
    const model = new ParamModel(preset);
    model.load({ size: 0.8, mode: "z", unknown: 1 });
    expect(model.get("size")).toBe(0.8);
    expect(model.get("mode")).toBe("b");
    expect(model.modified("size")).toBe(true);
    expect(model.modified("mode")).toBe(false);
    expect(model.modified("nope")).toBe(false);
    expect(model.changed).toBe(true);
    expect(model.resetOne("size")).toBe(0.5);
    expect(model.resetOne("nope")).toBeNull();
    expect(model.changed).toBe(false);
  });
});
