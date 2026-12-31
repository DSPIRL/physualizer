export const PLAYER_HINT_KEY = "physualizer.player";

export type PlayerSource = "url" | "display" | "auto";

export interface PlayerChoice {
  readonly player: string | null;
  readonly source: PlayerSource;
}

export function choosePlayer(url: string | null, stored: string | null): PlayerChoice {
  if (url) return { player: url, source: "url" };
  if (stored) return { player: stored, source: "display" };
  return { player: null, source: "auto" };
}

export function playerFromDisplay(url: string | null, saved: string | null): { readonly pinned: string | null; readonly adopt: boolean } {
  return url ? { pinned: url, adopt: false } : { pinned: saved, adopt: true };
}

export function playerHint(storage: Pick<Storage, "getItem"> | null): string | null {
  try {
    const value = storage?.getItem(PLAYER_HINT_KEY);
    return value && value.length <= 200 ? value : null;
  } catch {
    return null;
  }
}

export function storePlayerHint(storage: Pick<Storage, "setItem" | "removeItem"> | null, player: string | null): void {
  try {
    if (player) storage?.setItem(PLAYER_HINT_KEY, player);
    else storage?.removeItem(PLAYER_HINT_KEY);
  } catch {
    return;
  }
}
