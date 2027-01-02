export interface PickGuardOptions {
  readonly chosen: () => string | null;
  readonly onGone: (player: string | null) => void;
}

export class PickGuard {
  private selecting = 0;
  private missed: { readonly player: string | null } | null = null;

  constructor(private readonly options: PickGuardOptions) {}

  gone(): void {
    const player = this.options.chosen();
    if (this.selecting > 0) this.missed = { player };
    else this.options.onGone(player);
  }

  async select<T>(run: () => Promise<T>): Promise<T> {
    this.selecting++;
    try {
      return await run();
    } finally {
      this.selecting--;
      const missed = this.missed;
      if (this.selecting === 0 && missed) {
        this.missed = null;
        if (this.options.chosen() === missed.player) this.options.onGone(missed.player);
      }
    }
  }
}
