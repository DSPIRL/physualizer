import { describe, expect, it } from "vitest";
import { PickGuard } from "./pickGuard";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(initial: string | null) {
  let chosen = initial;
  const gone: (string | null)[] = [];
  const guard = new PickGuard({ onGone: (player) => gone.push(player), chosen: () => chosen });
  return { guard, gone, choose: (player: string | null) => void (chosen = player) };
}

describe("PickGuard", () => {
  it("passes a gone player on at once outside a selection", () => {
    const { guard, gone } = setup("attic");
    guard.gone();
    expect(gone).toEqual(["attic"]);
  });

  it("holds a gone player during a selection and passes it on when the selection fails", async () => {
    const { guard, gone } = setup("attic");
    const pending = deferred();
    const selected = guard.select(() => pending.promise);
    guard.gone();
    expect(gone).toEqual([]);
    pending.reject(new Error("no_player"));
    await expect(selected).rejects.toThrow("no_player");
    expect(gone).toEqual(["attic"]);
  });

  it("drops the old player's gone once the selection moved onto another one", async () => {
    const { guard, gone, choose } = setup("attic");
    const pending = deferred();
    const selected = guard.select(() => pending.promise);
    guard.gone();
    choose("kitchen");
    pending.resolve();
    await selected;
    expect(gone).toEqual([]);
  });

  it("passes on a gone player after the selection ended, as while the choice is saved", async () => {
    const { guard, gone, choose } = setup("attic");
    const pending = deferred();
    const selected = guard.select(() => pending.promise);
    choose("kitchen");
    pending.resolve();
    await selected;
    guard.gone();
    expect(gone).toEqual(["kitchen"]);
  });

  it("waits for overlapping selections to end before deciding", async () => {
    const { guard, gone } = setup("attic");
    const first = deferred();
    const second = deferred();
    const one = guard.select(() => first.promise);
    const two = guard.select(() => second.promise);
    guard.gone();
    first.reject(new Error("timeout"));
    await expect(one).rejects.toThrow();
    expect(gone).toEqual([]);
    second.reject(new Error("timeout"));
    await expect(two).rejects.toThrow();
    expect(gone).toEqual(["attic"]);
  });
});
