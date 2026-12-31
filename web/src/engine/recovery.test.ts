import { describe, expect, it } from "vitest";
import { PresetGuard } from "./recovery";

const bundled = { id: "bundled:demo", bundled: true };
const imported = { id: "user:abc", bundled: false, background: "void main() {}" };

describe("PresetGuard", () => {
  it("keeps a bundled preset across context loss", () => {
    const guard = new PresetGuard(bundled);
    expect(guard.afterContextLoss(bundled)).toBe(bundled);
    expect(guard.quarantinedIds).toEqual([]);
  });

  it("quarantines a user preset and falls back to the bundled one", () => {
    const guard = new PresetGuard(bundled);
    expect(guard.afterContextLoss(imported)).toBe(bundled);
    expect(guard.isQuarantined(imported)).toBe(true);
    expect(guard.choose(imported)).toBe(bundled);
    expect(guard.choose({ ...imported, id: "user:other" }).id).toBe("user:other");
  });

  it("never quarantines bundled presets", () => {
    const guard = new PresetGuard(bundled);
    guard.quarantine(bundled);
    expect(guard.isQuarantined(bundled)).toBe(false);
  });
});
