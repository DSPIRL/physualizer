import { describe, expect, it } from "vitest";
import { SILENT_FEATURES } from "../analysis/features";
import orbit from "../../../providers/physualizer/presets/orbit.physualizer.json";
import {
  checkDraft,
  countByTab,
  jsonErrorOffset,
  lineColumnAt,
  locatePath,
  offsetAt,
  problemDiagnostic,
  ShaderCheck,
  shaderDiagnostics,
  tabForPath,
  validationDiagnostics,
} from "./diagnostics";
import { Draft, draftText } from "./draft";
import { markRanges, marksFor } from "./editor";
import { applyBeatOverrides, applyFeatureOverrides, sanitizeOverride } from "./overrides";
import { beatPeriod, beatsIn, noise, renderSignal, sweepFrequency, TEST_RATE, TEST_SIGNALS, TestSignalSource } from "./signals";

const rms = (samples: Float32Array): number => Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / Math.max(1, samples.length));

describe("test signals", () => {
  it("are deterministic and independent of block boundaries", () => {
    for (const kind of TEST_SIGNALS) {
      const whole = renderSignal(kind, 1000, 4096);
      const first = renderSignal(kind, 1000, 1500);
      const second = renderSignal(kind, 2500, 2596);
      expect([...first.left, ...second.left]).toEqual([...whole.left]);
      expect([...first.right, ...second.right]).toEqual([...whole.right]);
      expect(renderSignal(kind, 1000, 4096)).toEqual(whole);
    }
  });

  it("stay finite and within full scale", () => {
    for (const kind of TEST_SIGNALS) {
      const { left, right } = renderSignal(kind, 0, TEST_RATE * 3);
      const bad = [...left, ...right].filter((x) => !Number.isFinite(x) || Math.abs(x) > 1);
      expect(bad).toEqual([]);
    }
  });

  it("make silence silent and the others audible", () => {
    expect(rms(renderSignal("silence", 0, TEST_RATE).left)).toBe(0);
    expect(rms(renderSignal("kick", 0, TEST_RATE).left)).toBeGreaterThan(0.05);
    expect(rms(renderSignal("sweep", 0, TEST_RATE).left)).toBeGreaterThan(0.3);
    expect(rms(renderSignal("noise", 0, Math.round(TEST_RATE * 0.3)).left)).toBeGreaterThan(0.2);
  });

  it("puts the kick on the beat: loud just after each beat, quiet just before", () => {
    const period = beatPeriod();
    expect(period).toBe(11025);
    const onBeat = rms(renderSignal("kick", period * 3, 400).left);
    const beforeBeat = rms(renderSignal("kick", period * 4 - 1500, 400).left);
    expect(onBeat).toBeGreaterThan(beforeBeat * 5);
  });

  it("schedules 120 BPM beats with a downbeat every four", () => {
    const beats = beatsIn("kick", 0, TEST_RATE * 4);
    expect(beats.map((b) => b.sample)).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map((i) => i * 11025));
    expect(beats.map((b) => b.downbeat)).toEqual([true, false, false, false, true, false, false, false]);
    expect(beatsIn("kick", 1, 11025)).toEqual([]);
    expect(beatsIn("sweep", 0, TEST_RATE * 4)).toEqual([]);
  });

  it("bursts noise for 0.4 s every 2 s", () => {
    expect(rms(renderSignal("noise", Math.round(TEST_RATE * 0.1), 2000).left)).toBeGreaterThan(0.2);
    expect(rms(renderSignal("noise", Math.round(TEST_RATE * 1), 2000).left)).toBe(0);
    expect(rms(renderSignal("noise", Math.round(TEST_RATE * 2.1), 2000).left)).toBeGreaterThan(0.2);
  });

  it("sweeps from 40 Hz to 8 kHz and loops", () => {
    expect(sweepFrequency(0)).toBeCloseTo(40);
    expect(sweepFrequency(7.999)).toBeCloseTo(8000, -2);
    expect(sweepFrequency(8)).toBeCloseTo(40);
    expect(sweepFrequency(4)).toBeCloseTo(Math.sqrt(40 * 8000));
  });

  it("hashes noise into -1..1", () => {
    const values = Array.from({ length: 2000 }, (_, i) => noise(i));
    expect(Math.min(...values)).toBeGreaterThanOrEqual(-1);
    expect(Math.max(...values)).toBeLessThanOrEqual(1);
    expect(Math.abs(values.reduce((a, b) => a + b, 0) / values.length)).toBeLessThan(0.1);
    expect(noise(5, 1)).not.toBe(noise(5, 2));
  });

  it("streams whole blocks in real time without drift", () => {
    const source = new TestSignalSource("kick", TEST_RATE, 1024);
    let samples = 0;
    let beats = 0;
    for (let i = 0; i < 600; i++) {
      const out = source.advance(1 / 60);
      expect(out.start).toBe(samples);
      for (const block of out.blocks) {
        expect(block.left.length).toBe(1024);
        samples += block.left.length;
      }
      beats += out.beats.length;
    }
    expect(Math.abs(samples - TEST_RATE * 10)).toBeLessThanOrEqual(1024);
    expect(beats).toBe(20);
    expect(source.advance(10).blocks.length).toBeLessThanOrEqual(Math.ceil((TEST_RATE * 0.25) / 1024) + 1);
    source.reset("silence");
    expect(source.position).toBe(0);
  });
});

describe("input overrides", () => {
  it("replace only the overridden levels", () => {
    const out = applyFeatureOverrides(SILENT_FEATURES, { bass: 1.5, balance: -3 });
    expect(out.levels.bass).toEqual({ value: 1.5, fast: 1.5, slow: 1.5 });
    expect(out.levels.balance).toEqual({ value: -1, fast: -1, slow: -1 });
    expect(out.levels.mid).toBe(SILENT_FEATURES.levels.mid);
    expect(out.bands).toBe(SILENT_FEATURES.bands);
    expect(SILENT_FEATURES.levels.bass.fast).toBe(0);
    expect(applyFeatureOverrides(SILENT_FEATURES, {})).toBe(SILENT_FEATURES);
  });

  it("override beat inputs within 0..1", () => {
    expect(applyBeatOverrides({ pulse: 0.2, downbeat: 0.1 }, { pulse: 5 })).toEqual({ pulse: 1, downbeat: 0.1 });
    expect(applyBeatOverrides({ pulse: 0.2, downbeat: 0.1 }, {})).toEqual({ pulse: 0.2, downbeat: 0.1 });
    expect(sanitizeOverride("rms", Number.NaN)).toBeUndefined();
  });
});

describe("diagnostics", () => {
  const valid = draftText(orbit);

  it("maps offsets to line and column and back", () => {
    const text = "ab\ncde\n\nf";
    expect(lineColumnAt(text, 0)).toEqual({ line: 1, column: 1 });
    expect(lineColumnAt(text, 4)).toEqual({ line: 2, column: 2 });
    expect(lineColumnAt(text, 8)).toEqual({ line: 4, column: 1 });
    expect(offsetAt(text, 2, 2)).toBe(4);
    expect(offsetAt(text, 9, 1)).toBe(text.length);
  });

  it("finds the position of a JSON syntax error", () => {
    expect(jsonErrorOffset("{}", "Unexpected token } in JSON at position 7")).toBe(2);
    expect(jsonErrorOffset('{\n "a": }', "Unexpected token '}', ... (line 2 column 7)")).toBe(8);
    expect(jsonErrorOffset('{"a":', "Unexpected end of JSON input")).toBe(5);
    expect(jsonErrorOffset("x", "something else")).toBeNull();
  });

  it("reports a JSON error with its line", () => {
    const text = '{\n  "format": 1,\n  "meta": {,\n}';
    const result = checkDraft(text);
    expect(result.ok).toBe(false);
    const [first] = result.diagnostics;
    expect(first?.tab).toBe("json");
    expect(first?.line).toBe(3);
  });

  it("sends validation errors to the editor that holds them", () => {
    expect(tabForPath("code")).toBe("code");
    expect(tabForPath("code 3:4")).toBe("code");
    expect(tabForPath("code (frame)")).toBe("code");
    expect(tabForPath("layers.background.shader")).toBe("background");
    expect(tabForPath("layers.feedback.shader")).toBe("feedback");
    expect(tabForPath("layers.post.shader")).toBe("post");
    expect(tabForPath("layers.post.shadertoy")).toBe("json");
    expect(tabForPath("meta.name")).toBe("json");
  });

  it("locates a validation path in the JSON text", () => {
    const text = '{\n  "meta": {\n    "name": ""\n  },\n  "params": { "hue": { "min": 2 } }\n}';
    expect(lineColumnAt(text, locatePath(text, "meta.name")?.offset ?? -1)).toEqual({ line: 3, column: 5 });
    expect(lineColumnAt(text, locatePath(text, "params.hue.min")?.offset ?? -1).line).toBe(5);
    expect(locatePath(text, "nothing.here")).toBeNull();
    const [d] = validationDiagnostics(text, [{ path: "meta.name", message: "is required" }]);
    expect(d).toMatchObject({ tab: "json", line: 3, column: 5, message: "is required" });
  });

  it("accepts a bundled preset", () => {
    const result = checkDraft(valid);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports schema problems from validation", () => {
    const broken = structuredClone(orbit) as Record<string, unknown>;
    (broken["meta"] as Record<string, unknown>)["intensity"] = "loud";
    const result = checkDraft(draftText(broken));
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]).toMatchObject({ tab: "json", where: "meta.intensity" });
    expect(result.diagnostics[0]?.line).not.toBeNull();
  });

  it("reports expression errors with line, column and length in the code editor", () => {
    const draft = new Draft(orbit);
    draft.setText("code", "frame {\n  x = 1 +;\n}\n");
    const result = checkDraft(draft.json);
    expect(result.ok).toBe(false);
    const [first] = result.diagnostics;
    expect(first?.tab).toBe("code");
    expect(first?.line).toBe(2);
    expect(first?.column).toBeGreaterThan(1);
    expect(first?.length).toBeGreaterThan(0);
  });

  it("maps runtime problems and shader logs", () => {
    expect(problemDiagnostic({ where: "code 4:7", message: "bad" })).toMatchObject({ tab: "code", line: 4, column: 7 });
    expect(problemDiagnostic({ where: "code (frame)", message: "budget" })).toMatchObject({ tab: "code", line: null });
    expect(problemDiagnostic({ where: "layers", message: "off" })).toMatchObject({ tab: "json", line: null });
    const shader = shaderDiagnostics("post", [
      { stage: "fragment", line: 12, message: "'foo' : undeclared identifier" },
      { stage: "link", line: null, message: "failed" },
      { stage: "fragment", line: null, message: "\0" },
    ]);
    expect(shader).toEqual([
      { tab: "post", line: 12, column: 1, length: 0, where: "post fragment:12", message: "'foo' : undeclared identifier" },
      { tab: "post", line: null, column: null, length: 0, where: "post link", message: "failed" },
    ]);
    expect(countByTab(shader)).toEqual({ code: 0, background: 0, feedback: 0, post: 2, json: 0 });
  });

  it("compiles shaders again only when an edit can change them", () => {
    const compiled: string[] = [];
    const check = new ShaderCheck((entry) => {
      compiled.push(entry.preset.meta.name);
      return entry.preset.layers.background?.shader?.includes("broken") ? [{ tab: "background", line: 1, column: 1, length: 0, where: "background", message: "bad" }] : [];
    });
    const run = (edit: (preset: typeof orbit) => void, id = "studio:draft") => {
      const copy = structuredClone(orbit);
      edit(copy);
      const result = checkDraft(JSON.stringify(copy));
      if (!result.ok) throw new Error(result.diagnostics.map((d) => d.message).join(", "));
      return check.run({ id, bundled: false, preset: result.preset });
    };
    expect(run(() => {})).toEqual([]);
    expect(compiled).toHaveLength(1);
    run((p) => {
      p.params.hue.default = 0.5;
    });
    run((p) => {
      p.params.hue.label = "Tint";
      p.params.hue.max = 2;
      p.meta.name = "Renamed";
      p.meta.description = "Other words";
    });
    run((p) => {
      p.code = `${p.code}\n`;
    });
    expect(compiled).toHaveLength(1);
    run((p) => {
      p.layers.background.shader = `${p.layers.background.shader}\n`;
    });
    expect(compiled).toHaveLength(2);
    expect(
      run((p) => {
        p.layers.background.shader = `${p.layers.background.shader}\n// broken`;
      }),
    ).toHaveLength(1);
    expect(
      run((p) => {
        p.layers.background.shader = `${p.layers.background.shader}\n// broken`;
        p.params.hue.default = 0.25;
      }),
    ).toHaveLength(1);
    expect(compiled).toHaveLength(3);
    run((p) => {
      Object.assign(p.params, { tint: { type: "colour", default: [1, 0, 0], label: "Tint" } });
    });
    run(() => {}, "studio:user:other");
    expect(compiled).toHaveLength(5);
  });

  it("builds editor marks from diagnostics and merges overlapping ranges", () => {
    const text = "one\ntwo three\nfour";
    const marks = marksFor([
      { tab: "code", line: 2, column: 5, length: 3, where: "", message: "a" },
      { tab: "code", line: 2, column: 6, length: 4, where: "", message: "b" },
      { tab: "code", line: 3, column: null, length: 0, where: "", message: "c" },
      { tab: "code", line: null, column: null, length: 0, where: "", message: "d" },
    ]);
    expect(marks).toHaveLength(3);
    expect(markRanges(text, marks)).toEqual([
      { start: 8, end: 13, message: "a\nb" },
      { start: 14, end: 18, message: "c" },
    ]);
  });
});

describe("draft", () => {
  it("edits code and shaders through the JSON document", () => {
    const draft = new Draft(orbit);
    expect(draft.text("code")).toBe(orbit.code);
    expect(draft.setText("code", "frame { }")).toBe(true);
    expect(JSON.parse(draft.json).code).toBe("frame { }");
    draft.setText("post", "void main() {}");
    expect(JSON.parse(draft.json).layers.post).toEqual({ shader: "void main() {}" });
    draft.setText("post", "");
    expect(JSON.parse(draft.json).layers.post).toBeUndefined();
    draft.setName("Renamed");
    expect(draft.name).toBe("Renamed");
    expect(JSON.parse(draft.json).meta.name).toBe("Renamed");
  });

  it("keeps broken JSON text and locks the other editors until it parses", () => {
    const draft = new Draft(orbit);
    expect(draft.setText("json", "{ nope")).toBe(false);
    expect(draft.json).toBe("{ nope");
    expect(draft.editable).toBe(false);
    expect(draft.setText("code", "frame {}")).toBe(false);
    expect(draft.setText("json", '{"format":1}')).toBe(true);
    expect(draft.value).toEqual({ format: 1 });
  });

  it("keeps the feedback layer when its shader is cleared", () => {
    const draft = new Draft({ format: 1, layers: { feedback: { shader: "x", wrap: true } } });
    draft.setText("feedback", "");
    expect(JSON.parse(draft.json).layers.feedback).toEqual({ wrap: true });
    expect(draft.hasLayer("feedback")).toBe(true);
    expect(draft.hasLayer("background")).toBe(false);
  });
});
