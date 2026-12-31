import { describe, expect, it } from "vitest";
import { createContext } from "./context";

describe("createContext", () => {
  it("returns null when WebGL2 is unavailable", () => {
    expect(createContext({ getContext: () => null })).toBeNull();
  });

  it("asks for a WebGL2 context", () => {
    const requested: string[] = [];
    createContext({
      getContext: (id) => {
        requested.push(id);
        return null;
      },
    });
    expect(requested).toEqual(["webgl2"]);
  });
});
