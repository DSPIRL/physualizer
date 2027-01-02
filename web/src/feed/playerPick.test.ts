import { describe, expect, it } from "vitest";
import { appWatchTarget } from "./app";
import { PlayerPick } from "./playerPick";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(initial: string | null) {
  const world = {
    chosen: initial,
    requested: initial,
    missing: false,
    watching: initial as string | null,
    log: [] as string[],
  };
  const selects: ReturnType<typeof deferred<void>>[] = [];
  const saves: ReturnType<typeof deferred<boolean>>[] = [];
  const fallBack = () => {
    world.log.push(`gone ${world.requested}`);
    world.missing = true;
    rewatch();
  };
  const rewatch = () => {
    const target = appWatchTarget(world.requested, world.missing);
    if (target !== world.watching) world.log.push(`watch ${target}`);
    world.watching = target;
  };
  const pick = new PlayerPick({
    chosen: () => world.chosen,
    select: (player) => {
      const next = deferred<void>();
      selects.push(next);
      return next.promise.then(() => void (world.chosen = player));
    },
    apply: (player) => void (world.requested = player),
    remember: () => {
      const next = deferred<boolean>();
      saves.push(next);
      return next.promise;
    },
    found: () => void (world.missing = false),
    rewatch,
    onGone: fallBack,
  });
  const gone = (player: string | null) => pick.gone(player);
  return { world, pick, selects, saves, gone };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("appWatchTarget", () => {
  it("watches the chosen player, and the app's own while it is missing", () => {
    expect(appWatchTarget("attic", false)).toBe("attic");
    expect(appWatchTarget("attic", true)).toBeNull();
    expect(appWatchTarget(null, false)).toBeNull();
  });
});

describe("PlayerPick", () => {
  it("selects, applies, remembers and watches the picked player", async () => {
    const { world, pick, selects, saves } = setup("attic");
    const picked = pick.pick("kitchen");
    selects[0]!.resolve(undefined);
    await settle();
    expect(world.requested).toBe("kitchen");
    saves[0]!.resolve(true);
    expect(await picked).toBe(true);
    expect(world.log).toEqual(["watch kitchen"]);
  });

  it("passes a loss on at once outside a selection", () => {
    const { world, gone } = setup("attic");
    gone("attic");
    expect(world.log).toEqual(["gone attic", "watch null"]);
  });

  it("falls back from the old player when it was lost while a failing pick ran", async () => {
    const { world, pick, selects, gone } = setup("attic");
    const picked = pick.pick("kitchen");
    gone("attic");
    expect(world.log).toEqual([]);
    selects[0]!.reject(new Error("timeout"));
    await expect(picked).rejects.toThrow("timeout");
    expect(world.log).toEqual(["gone attic", "watch null"]);
  });

  it("ignores the old player's loss once the pick moved onto another one", async () => {
    const { world, pick, selects, saves, gone } = setup("attic");
    const picked = pick.pick("kitchen");
    gone("attic");
    selects[0]!.resolve(undefined);
    await settle();
    saves[0]!.resolve(true);
    await picked;
    expect(world.log).toEqual(["watch kitchen"]);
    expect(world.missing).toBe(false);
  });

  it("falls back from the picked player when it was lost before the pick settled, and keeps it missing", async () => {
    const { world, pick, selects, saves, gone } = setup("attic");
    world.missing = true;
    const picked = pick.pick("kitchen");
    world.chosen = "kitchen";
    gone("kitchen");
    selects[0]!.resolve(undefined);
    await settle();
    expect(world.log).toEqual(["gone kitchen", "watch null"]);
    expect(world.missing).toBe(true);
    saves[0]!.resolve(true);
    await picked;
    expect(world.log).toEqual(["gone kitchen", "watch null"]);
    expect(world.watching).toBeNull();
    expect(world.requested).toBe("kitchen");
  });

  it("does not watch the picked player over a fallback that came while the choice was saved", async () => {
    const { world, pick, selects, saves, gone } = setup("attic");
    const picked = pick.pick("kitchen");
    selects[0]!.resolve(undefined);
    await settle();
    gone("kitchen");
    saves[0]!.resolve(true);
    await picked;
    expect(world.log).toEqual(["gone kitchen", "watch null"]);
    expect(world.missing).toBe(true);
  });

  it("forgets a loss and ignores the answer of a pick made on a replaced client", async () => {
    const { world, pick, selects, gone } = setup("attic");
    const picked = pick.pick("kitchen");
    gone("attic");
    pick.reset();
    selects[0]!.reject(new Error("stopped"));
    await expect(picked).rejects.toThrow("stopped");
    expect(world.log).toEqual([]);
    gone("attic");
    expect(world.log).toEqual(["gone attic", "watch null"]);
  });

  it("stops a pick whose client was replaced while it selected", async () => {
    const { world, pick, selects, saves } = setup("attic");
    const picked = pick.pick("kitchen");
    pick.reset();
    selects[0]!.resolve(undefined);
    await expect(picked).rejects.toMatchObject({ code: "superseded" });
    expect(world.requested).toBe("attic");
    expect(saves).toEqual([]);
    expect(world.log).toEqual([]);
  });

  it("does not watch the picked player when its client was replaced while the choice was saved", async () => {
    const { world, pick, selects, saves } = setup("attic");
    const picked = pick.pick("kitchen");
    selects[0]!.resolve(undefined);
    await settle();
    pick.reset();
    saves[0]!.resolve(true);
    await expect(picked).rejects.toMatchObject({ code: "superseded" });
    expect(world.log).toEqual([]);
  });

  it("decides once overlapping picks have all settled", async () => {
    const { world, pick, selects, gone } = setup("attic");
    const one = pick.pick("kitchen");
    const two = pick.pick("office");
    gone("attic");
    selects[0]!.reject(new Error("timeout"));
    await expect(one).rejects.toThrow();
    expect(world.log).toEqual([]);
    selects[1]!.reject(new Error("timeout"));
    await expect(two).rejects.toThrow();
    expect(world.log).toEqual(["gone attic", "watch null"]);
  });
});
