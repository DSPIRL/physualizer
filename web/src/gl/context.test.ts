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

  it("keeps a transparent canvas by default and for embeds, and an opaque one when asked", () => {
    const alpha = (options?: { opaque?: boolean }) => {
      let attributes: WebGLContextAttributes | undefined;
      createContext(
        {
          getContext: (_id, requested) => {
            attributes = requested;
            return null;
          },
        },
        options,
      );
      return attributes?.alpha;
    };
    expect(alpha()).toBe(true);
    expect(alpha({ opaque: false })).toBe(true);
    expect(alpha({ opaque: true })).toBe(false);
  });
});
