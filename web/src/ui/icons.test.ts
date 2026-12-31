import { describe, expect, it } from "vitest";
import { ICONS, type IconName } from "./icons";

describe("icon kit", () => {
  it("defines non-empty SVG geometry for every icon", () => {
    const names = Object.keys(ICONS) as IconName[];
    expect(names.length).toBeGreaterThan(20);
    for (const name of names) {
      const def = ICONS[name];
      expect(def.nodes.length, name).toBeGreaterThan(0);
      for (const node of def.nodes) {
        if (node[0] === "path" || node[0] === "polyline" || node[0] === "polygon") {
          expect(node[1].trim().length, `${name}:${node[0]}`).toBeGreaterThan(0);
        } else if (node[0] === "circle") {
          expect(node[3], `${name}:circle`).toBeGreaterThan(0);
        } else if (node[0] === "rect") {
          expect(node[3], `${name}:rect`).toBeGreaterThan(0);
          expect(node[4], `${name}:rect`).toBeGreaterThan(0);
        }
      }
    }
  });
});
