import { describe, expect, it } from "vitest";
import type { ArtworkFrame } from "../feed/protocol";
import { ArtworkLoader } from "./artwork";

class FakeBitmap {
  closed = false;
  constructor(readonly name: string) {}
  close(): void {
    this.closed = true;
  }
}

const frame = (artworkId: number, name: string | null): ArtworkFrame => ({
  kind: "artwork",
  artworkId,
  format: name ? "jpeg" : null,
  data: new TextEncoder().encode(name ?? ""),
});

function setup() {
  const shown: (string | null)[] = [];
  const pending: (() => void)[] = [];
  const bitmaps: FakeBitmap[] = [];
  const loader = new ArtworkLoader(
    (image) => shown.push(image ? (image as unknown as FakeBitmap).name : null),
    (data) =>
      new Promise((resolve, reject) => {
        const name = new TextDecoder().decode(data);
        pending.push(() => {
          if (name === "broken") reject(new Error("bad image"));
          const bitmap = new FakeBitmap(name);
          bitmaps.push(bitmap);
          resolve(bitmap as unknown as ImageBitmap);
        });
      }),
  );
  return { loader, shown, pending, bitmaps };
}

describe("ArtworkLoader", () => {
  it("shows decoded artwork and frees the image it replaces", async () => {
    const { loader, shown, pending, bitmaps } = setup();
    const first = loader.receive(frame(1, "one"));
    pending.shift()?.();
    await first;
    expect(loader.ready).toBe(true);
    const second = loader.receive(frame(2, "two"));
    pending.shift()?.();
    await second;
    expect(shown).toEqual(["one", "two"]);
    expect(bitmaps.map((b) => b.closed)).toEqual([true, false]);
    await loader.receive(frame(3, null));
    expect(shown.at(-1)).toBeNull();
    expect(loader.ready).toBe(false);
    expect(bitmaps[1]?.closed).toBe(true);
  });

  it("drops a decode that finishes after newer artwork arrived", async () => {
    const { loader, shown, pending, bitmaps } = setup();
    const slow = loader.receive(frame(1, "slow"));
    const fast = loader.receive(frame(2, "fast"));
    pending[1]?.();
    await fast;
    pending[0]?.();
    await slow;
    expect(shown).toEqual(["fast"]);
    expect(bitmaps.find((b) => b.name === "slow")?.closed).toBe(true);
  });

  it("clears the artwork when an image cannot be decoded", async () => {
    const { loader, shown, pending } = setup();
    const done = loader.receive(frame(1, "broken"));
    pending.shift()?.();
    await done;
    expect(shown).toEqual([null]);
  });
});
