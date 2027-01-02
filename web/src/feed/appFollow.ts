export const FOLLOW_RETRY_MS = 2_000;

const TRANSIENT = new Set(["timeout", "disconnected", "busy", "superseded", "internal"]);

export function transientFailure(error: unknown): boolean {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && TRANSIENT.has(code);
}

export interface FollowControl {
  readonly acceptedPlayer: string | null;
  selectPlayer(player: string | null): Promise<void>;
}

export type FollowView = "rule" | "shown" | "hidden";

export interface AppFollowOptions {
  readonly following: () => boolean;
  readonly onChange: () => void;
  readonly retryMs?: number;
  readonly setTimer?: (run: () => void, ms: number) => unknown;
  readonly clearTimer?: (timer: unknown) => void;
}

export class AppFollow {
  private watchedId: string | null | undefined = undefined;
  private control: FollowControl | null = null;
  private connected = false;
  private confirmedId: string | null = null;
  private refused: string | null = null;
  private announcement = 0;
  private selection = 0;
  private selecting = false;
  private manualRuns = 0;
  private retryTimer: unknown = null;
  private readonly setTimer: (run: () => void, ms: number) => unknown;
  private readonly clearTimer: (timer: unknown) => void;

  constructor(private readonly options: AppFollowOptions) {
    this.setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  }

  get watched(): string | null | undefined {
    return this.watchedId;
  }

  get confirmed(): string | null {
    return this.confirmedId;
  }

  get pinnable(): boolean {
    return this.view !== "hidden";
  }

  get told(): boolean {
    return this.options.following() && this.watchedId !== undefined;
  }

  get view(): FollowView {
    if (!this.told) return "rule";
    const watched = this.watchedId;
    const shown = watched !== null && watched !== this.refused && this.connected && this.manualRuns === 0 && this.confirmedId === watched;
    return shown ? "shown" : "hidden";
  }

  attach(control: FollowControl | null): void {
    this.control = control;
    this.connected = false;
    this.confirmedId = null;
    this.refused = null;
    this.invalidate();
  }

  restartWatch(): void {
    this.watchedId = undefined;
    this.announcement++;
    this.refused = null;
    this.stopRetry();
  }

  announce(player: string | null): void {
    this.watchedId = player;
    this.announcement++;
    this.refused = null;
    this.reconcile();
  }

  connection(connected: boolean): void {
    this.connected = connected;
    this.confirmedId = null;
    this.invalidate();
    this.reconcile();
  }

  attached(player: string): boolean {
    const moved = player !== this.confirmedId;
    this.confirmedId = player;
    this.reconcile();
    return moved;
  }

  gone(): void {
    this.confirmedId = null;
    this.invalidate();
    this.reconcile();
  }

  async manual<T>(run: () => Promise<T>): Promise<T> {
    this.manualRuns++;
    this.invalidate();
    this.options.onChange();
    try {
      return await run();
    } finally {
      this.manualRuns--;
      this.reconcile();
      this.options.onChange();
    }
  }

  private invalidate(): void {
    this.selection++;
    this.selecting = false;
    this.stopRetry();
  }

  private stopRetry(): void {
    if (this.retryTimer === null) return;
    this.clearTimer(this.retryTimer);
    this.retryTimer = null;
  }

  private reconcile(): void {
    const target = this.watchedId;
    const control = this.control;
    if (typeof target !== "string" || !control || !this.connected || this.manualRuns > 0 || this.selecting) return;
    if (!this.options.following() || target === this.refused) return;
    if (this.confirmedId === target && control.acceptedPlayer === target) return;
    this.stopRetry();
    this.selecting = true;
    const selection = ++this.selection;
    const announcement = this.announcement;
    const current = () => this.watchedId === target && this.announcement === announcement;
    control.selectPlayer(target).then(
      () => {
        if (selection !== this.selection) return;
        this.selecting = false;
        if (!current()) this.reconcile();
        this.options.onChange();
      },
      (error: unknown) => {
        if (selection !== this.selection) return;
        this.selecting = false;
        if (!current()) this.reconcile();
        else if (!transientFailure(error)) this.refused = target;
        else
          this.retryTimer = this.setTimer(() => {
            this.retryTimer = null;
            this.reconcile();
          }, this.options.retryMs ?? FOLLOW_RETRY_MS);
        this.options.onChange();
      },
    );
  }
}

export interface ControlEventsOptions {
  readonly follow: AppFollow | null;
  readonly pick: { gone(player: string | null): void };
  readonly onAttached: (id: string, name: string, moved: boolean) => void;
  readonly onDetached: () => void;
}

export interface ControlEvents {
  onPlayer(id: string, name: string): void;
  onPlayerGone(player: string, chosen: boolean): void;
  onConnection(connected: boolean): void;
}

export function controlEvents({ follow, pick, onAttached, onDetached }: ControlEventsOptions): ControlEvents {
  return {
    onPlayer: (id, name) => onAttached(id, name, follow?.attached(id) ?? false),
    onPlayerGone: (player, chosen) => {
      follow?.gone();
      onDetached();
      if (chosen) pick.gone(player);
    },
    onConnection: (connected) => follow?.connection(connected),
  };
}
