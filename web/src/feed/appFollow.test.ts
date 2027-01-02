import { describe, expect, it } from "vitest";
import { AppFollow, FOLLOW_RETRY_MS, type FollowControl, transientFailure } from "./appFollow";

interface Pending {
  readonly player: string | null;
  resolve(): void;
  reject(code: string): void;
}

class FakeControl implements FollowControl {
  readonly pending: Pending[] = [];
  readonly sent: (string | null)[] = [];
  acceptedPlayer: string | null = null;

  selectPlayer(player: string | null): Promise<void> {
    this.sent.push(player);
    return new Promise((resolve, reject) => {
      this.pending.push({
        player,
        resolve: () => {
          this.acceptedPlayer = player;
          resolve();
        },
        reject: (code) => reject(Object.assign(new Error(code), { code })),
      });
    });
  }

  answer(code?: string): Pending {
    const next = this.pending.shift();
    if (!next) throw new Error("nothing pending");
    if (code) next.reject(code);
    else next.resolve();
    return next;
  }
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function setup() {
  let following = true;
  let changes = 0;
  const timers: { run: () => void; ms: number; cleared: boolean }[] = [];
  const control = new FakeControl();
  const follow = new AppFollow({
    following: () => following,
    onChange: () => changes++,
    setTimer: (run, ms) => {
      const timer = { run, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => void ((timer as { cleared: boolean }).cleared = true),
  });
  follow.attach(control);
  follow.connection(true);
  const fire = () => {
    for (const timer of timers.splice(0)) if (!timer.cleared) timer.run();
  };
  return {
    follow,
    control,
    timers,
    fire,
    changes: () => changes,
    follows: (value: boolean) => void (following = value),
  };
}

async function onPlayer(player: string) {
  const world = setup();
  world.follow.announce(player);
  world.follow.attached(player);
  world.control.answer();
  await settle();
  return world;
}

describe("transientFailure", () => {
  it("retries lost answers and refuses the rest", () => {
    for (const code of ["timeout", "disconnected", "busy", "superseded", "internal"]) expect(transientFailure({ code })).toBe(true);
    for (const code of ["no_player", "forbidden", "unsupported", "bad_request", "stopped", "other"]) expect(transientFailure({ code })).toBe(false);
    expect(transientFailure(new Error("x"))).toBe(false);
    expect(transientFailure(null)).toBe(false);
  });
});

describe("AppFollow", () => {
  it("keeps the one playing rule until the app names a player, and when not following", () => {
    const { follow, control, follows } = setup();
    expect(follow.view).toBe("rule");
    expect(control.sent).toEqual([]);
    follow.announce("attic");
    follows(false);
    expect(follow.view).toBe("rule");
  });

  it("moves the controls onto the named player and shows it once the server confirms it, however it plays", async () => {
    const { follow, control } = setup();
    follow.announce("attic");
    expect(control.sent).toEqual(["attic"]);
    expect(follow.view).toBe("hidden");
    follow.attached("attic");
    expect(follow.view).toBe("shown");
    control.answer();
    await settle();
    expect(control.sent).toEqual(["attic"]);
    expect(follow.view).toBe("shown");
  });

  it("shows nothing for null, and keeps the controls where they are", async () => {
    const { follow, control } = await onPlayer("attic");
    follow.announce(null);
    expect(follow.view).toBe("hidden");
    expect(control.sent).toEqual(["attic"]);
    follow.announce("attic");
    expect(follow.view).toBe("shown");
    expect(control.sent).toEqual(["attic"]);
  });

  it("hides the old player at once on a switch, until the new one is confirmed", async () => {
    const { follow, control } = await onPlayer("attic");
    follow.announce("kitchen");
    expect(follow.view).toBe("hidden");
    expect(control.sent).toEqual(["attic", "kitchen"]);
    follow.attached("kitchen");
    expect(follow.view).toBe("shown");
  });

  it("sends one choice at a time and catches up with the latest announcement", async () => {
    const { follow, control } = setup();
    follow.announce("attic");
    follow.announce("kitchen");
    follow.announce("office");
    expect(control.sent).toEqual(["attic"]);
    control.answer();
    await settle();
    expect(control.sent).toEqual(["attic", "office"]);
    follow.attached("office");
    control.answer();
    await settle();
    expect(control.sent).toEqual(["attic", "office"]);
    expect(follow.view).toBe("shown");
  });

  it("lets a manual pick win over an app switch that comes while it runs", async () => {
    const { follow, control, follows } = await onPlayer("attic");
    const picked = follow.manual(async () => {
      await control.selectPlayer("cellar");
      follows(false);
      return "done";
    });
    follow.announce("kitchen");
    expect(follow.view).toBe("hidden");
    expect(control.sent).toEqual(["attic", "cellar"]);
    control.answer();
    expect(await picked).toBe("done");
    await settle();
    expect(control.sent).toEqual(["attic", "cellar"]);
    expect(follow.view).toBe("rule");
  });

  it("drops the answer of an automatic choice that a manual pick overtook", async () => {
    const { follow, control, follows } = await onPlayer("attic");
    follow.announce("kitchen");
    expect(control.sent).toEqual(["attic", "kitchen"]);
    const picked = follow.manual(async () => {
      await control.selectPlayer("cellar");
      follows(false);
    });
    control.answer();
    await settle();
    expect(control.sent).toEqual(["attic", "kitchen", "cellar"]);
    control.answer();
    await picked;
    await settle();
    expect(control.sent).toEqual(["attic", "kitchen", "cellar"]);
  });

  it("waits for the new watch after picking follow, instead of the player the old watch named", async () => {
    const { follow, control, follows } = setup();
    follows(false);
    follow.announce("pinned");
    expect(control.sent).toEqual([]);
    const picked = follow.manual(async () => {
      await control.selectPlayer(null);
      follows(true);
      expect(follow.view).toBe("hidden");
      await settle();
      follow.restartWatch();
    });
    control.answer();
    await picked;
    await settle();
    expect(control.sent).toEqual([null]);
    expect(follow.view).toBe("rule");
    follow.announce("kitchen");
    expect(control.sent).toEqual([null, "kitchen"]);
  });

  it("stays on the player the server still holds after a failed manual pick, and goes on following", async () => {
    const { follow, control } = await onPlayer("attic");
    const picked = follow.manual(() => control.selectPlayer("cellar"));
    control.answer("no_player");
    await expect(picked).rejects.toThrow("no_player");
    expect(control.sent).toEqual(["attic", "cellar"]);
    expect(follow.view).toBe("shown");
    follow.announce("kitchen");
    expect(control.sent).toEqual(["attic", "cellar", "kitchen"]);
  });

  it("retries after a transient failure, on a timer and on reconnect", async () => {
    const { follow, control, timers, fire } = await onPlayer("attic");
    follow.announce("kitchen");
    control.answer("timeout");
    await settle();
    expect(control.sent).toEqual(["attic", "kitchen"]);
    expect(timers.map((timer) => timer.ms)).toEqual([FOLLOW_RETRY_MS]);
    fire();
    expect(control.sent).toEqual(["attic", "kitchen", "kitchen"]);
    control.answer("disconnected");
    await settle();
    follow.connection(false);
    follow.connection(true);
    expect(control.sent).toEqual(["attic", "kitchen", "kitchen", "kitchen"]);
    expect(timers[0]?.cleared).toBe(true);
    expect(follow.view).toBe("hidden");
    follow.attached("kitchen");
    expect(follow.view).toBe("shown");
  });

  it("fails closed on a refusal: no retry, no count rule, until the app names the player again", async () => {
    const { follow, control, timers } = await onPlayer("attic");
    follow.announce("kitchen");
    control.answer("no_player");
    await settle();
    expect(timers).toEqual([]);
    expect(follow.view).toBe("hidden");
    follow.connection(false);
    follow.connection(true);
    expect(control.sent).toEqual(["attic", "kitchen"]);
    follow.announce("kitchen");
    expect(control.sent).toEqual(["attic", "kitchen", "kitchen"]);
  });

  it("selects a gone player again, and again on its next announcement", async () => {
    const { follow, control } = await onPlayer("attic");
    follow.gone();
    expect(follow.view).toBe("hidden");
    expect(control.sent).toEqual(["attic", "attic"]);
    control.answer("no_player");
    await settle();
    follow.announce(null);
    follow.announce("attic");
    expect(control.sent).toEqual(["attic", "attic", "attic"]);
    follow.attached("attic");
    control.answer();
    await settle();
    expect(follow.view).toBe("shown");
  });

  it("treats the player as unconfirmed while the controls are lost and until the server names it again", async () => {
    const { follow, control } = await onPlayer("attic");
    follow.connection(false);
    expect(follow.view).toBe("hidden");
    expect(follow.confirmed).toBeNull();
    follow.connection(true);
    expect(follow.view).toBe("hidden");
    expect(control.sent).toEqual(["attic", "attic"]);
    follow.attached("attic");
    expect(follow.view).toBe("shown");
  });

  it("forgets the watched player when the watch stops, and selects it again after the player was gone meanwhile", async () => {
    const { follow, control } = await onPlayer("attic");
    follow.restartWatch();
    expect(follow.view).toBe("rule");
    follow.gone();
    expect(control.sent).toEqual(["attic"]);
    follow.announce("attic");
    expect(control.sent).toEqual(["attic", "attic"]);
  });

  it("starts over on a new control client and ignores answers from the old one", async () => {
    const { follow, control } = setup();
    follow.announce("attic");
    const next = new FakeControl();
    follow.attach(next);
    expect(follow.view).toBe("hidden");
    follow.connection(true);
    expect(next.sent).toEqual(["attic"]);
    control.answer();
    await settle();
    expect(next.sent).toEqual(["attic"]);
    follow.attach(null);
    follow.connection(true);
    follow.announce("kitchen");
    expect(next.sent).toEqual(["attic"]);
  });

  it("moves on to the latest player when an obsolete choice is refused", async () => {
    const { follow, control, timers } = setup();
    follow.announce("attic");
    follow.announce("kitchen");
    control.answer("no_player");
    await settle();
    expect(control.sent).toEqual(["attic", "kitchen"]);
    expect(timers).toEqual([]);
    follow.attached("kitchen");
    control.answer();
    await settle();
    expect(follow.view).toBe("shown");
  });

  it("moves on at once when an obsolete choice times out", async () => {
    const { follow, control, timers } = setup();
    follow.announce("attic");
    follow.announce("kitchen");
    control.answer("timeout");
    await settle();
    expect(control.sent).toEqual(["attic", "kitchen"]);
    expect(timers).toEqual([]);
  });

  it("does not refuse a player named again while an older choice of it was refused", async () => {
    const { follow, control } = await onPlayer("attic");
    follow.gone();
    follow.announce(null);
    follow.announce("attic");
    control.answer("no_player");
    await settle();
    expect(control.sent).toEqual(["attic", "attic", "attic"]);
    follow.attached("attic");
    control.answer();
    await settle();
    expect(follow.view).toBe("shown");
  });

  it("selects the player again when the controls ended on another one, whatever was chosen before", async () => {
    const { follow, control } = await onPlayer("attic");
    follow.announce("kitchen");
    follow.attached("kitchen");
    follow.announce("attic");
    expect(follow.view).toBe("hidden");
    control.answer("timeout");
    await settle();
    expect(control.sent).toEqual(["attic", "kitchen", "attic"]);
  });

  it("hides a refused player even while the server shows it on its own", async () => {
    const { follow, control } = setup();
    follow.announce("attic");
    follow.attached("attic");
    expect(follow.view).toBe("shown");
    control.answer("forbidden");
    await settle();
    expect(follow.view).toBe("hidden");
    follow.attached("attic");
    expect(follow.view).toBe("hidden");
  });

  it("drops a choice and its retry once the controls are lost or the watch stops", async () => {
    const { follow, control, timers, changes } = setup();
    follow.announce("attic");
    control.answer("timeout");
    await settle();
    follow.restartWatch();
    expect(timers[0]?.cleared).toBe(true);
    follow.announce("attic");
    expect(control.sent).toEqual(["attic", "attic"]);
    follow.connection(false);
    const before = changes();
    control.answer();
    await settle();
    expect(changes()).toBe(before);
    follow.announce("kitchen");
    expect(control.sent).toEqual(["attic", "attic"]);
  });

  it("stops the retry timer once the controls are lost", async () => {
    const { follow, control, timers } = setup();
    follow.announce("attic");
    control.answer("timeout");
    await settle();
    follow.connection(false);
    expect(timers[0]?.cleared).toBe(true);
  });

  it("hides the player as soon as a manual pick starts", () => {
    const { follow, changes } = setup();
    follow.announce("attic");
    follow.attached("attic");
    const before = changes();
    void follow.manual(() => new Promise<void>(() => undefined));
    expect(changes()).toBe(before + 1);
    expect(follow.view).toBe("hidden");
  });

  it("asks to drop the old track whenever the controls land on another player, also between watches", async () => {
    const { follow } = await onPlayer("attic");
    expect(follow.attached("attic")).toBe(false);
    follow.restartWatch();
    expect(follow.attached("kitchen")).toBe(true);
    expect(follow.attached("kitchen")).toBe(false);
    follow.connection(false);
    follow.connection(true);
    expect(follow.attached("kitchen")).toBe(true);
  });

  it("lets the shown player be pinned, but not one that is hidden", async () => {
    const { follow, follows } = await onPlayer("attic");
    expect(follow.pinnable).toBe(true);
    follow.announce("kitchen");
    expect(follow.pinnable).toBe(false);
    follow.announce(null);
    expect(follow.pinnable).toBe(false);
    follow.restartWatch();
    expect(follow.pinnable).toBe(true);
    follows(false);
    follow.announce("kitchen");
    expect(follow.pinnable).toBe(true);
  });

  it("pins a watched player the server only happened to follow, once", async () => {
    const { follow, control } = setup();
    follow.attached("attic");
    follow.announce("attic");
    expect(follow.view).toBe("shown");
    expect(control.sent).toEqual(["attic"]);
    control.answer();
    await settle();
    follow.attached("attic");
    follow.announce("attic");
    expect(control.sent).toEqual(["attic"]);
  });

  it("does not send the choice again when the server took it but attached no player", async () => {
    const { follow, control } = setup();
    follow.announce("attic");
    control.answer();
    await settle();
    follow.announce(null);
    follow.announce("attic");
    expect(control.sent).toEqual(["attic", "attic"]);
    control.answer();
    await settle();
    expect(control.sent).toEqual(["attic", "attic"]);
  });

  it("tells about changes that come later", async () => {
    const { follow, control, changes } = setup();
    follow.announce("attic");
    const before = changes();
    control.answer();
    await settle();
    expect(changes()).toBe(before + 1);
  });
});
