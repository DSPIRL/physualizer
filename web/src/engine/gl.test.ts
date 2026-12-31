import { describe, expect, it } from "vitest";
import { parseShaderLog } from "./gl";

describe("parseShaderLog", () => {
  it("maps driver line numbers back to the author's source", () => {
    expect(
      parseShaderLog("ERROR: 0:27: 'foo' : undeclared identifier\nERROR: 0:27: '' : compilation terminated\n", "fragment", 20),
    ).toEqual([
      { stage: "fragment", line: 7, message: "'foo' : undeclared identifier" },
      { stage: "fragment", line: 7, message: "'' : compilation terminated" },
    ]);
  });

  it("keeps lines it cannot parse as messages without a line", () => {
    expect(parseShaderLog("Some driver message", "link")).toEqual([
      { stage: "link", line: null, message: "Some driver message" },
    ]);
  });
});
