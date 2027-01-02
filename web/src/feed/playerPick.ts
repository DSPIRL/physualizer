export interface PlayerPickOptions {
  readonly chosen: () => string | null;
  readonly select: (player: string | null) => Promise<void>;
  readonly apply: (player: string | null) => void;
  readonly remember: (player: string | null) => Promise<boolean>;
  readonly found: () => void;
  readonly rewatch: () => void;
  readonly onGone: (player: string | null) => void;
}

export class PlayerPick {
  private selecting = 0;
  private generation = 0;
  private missed: { readonly player: string | null } | null = null;

  constructor(private readonly options: PlayerPickOptions) {}

  reset(): void {
    this.generation++;
    this.selecting = 0;
    this.missed = null;
  }

  gone(player: string | null): void {
    if (this.selecting > 0) this.missed = { player };
    else this.options.onGone(player);
  }

  async pick(next: string | null): Promise<boolean> {
    const generation = this.generation;
    this.selecting++;
    try {
      await this.options.select(next);
    } catch (error) {
      if (this.settle(generation)) this.options.onGone(this.options.chosen());
      throw error;
    }
    if (generation !== this.generation) throw replaced();
    const lost = this.settle(generation);
    if (!lost) this.options.found();
    this.options.apply(next);
    if (lost) this.options.onGone(next);
    const remembered = await this.options.remember(next);
    if (generation !== this.generation) throw replaced();
    this.options.rewatch();
    return remembered;
  }

  private settle(generation: number): boolean {
    if (generation !== this.generation) return false;
    this.selecting--;
    const missed = this.missed;
    if (this.selecting > 0 || !missed) return false;
    this.missed = null;
    return this.options.chosen() === missed.player;
  }
}

function replaced(): Error {
  return Object.assign(new Error("The display reconnected"), { code: "superseded" });
}
