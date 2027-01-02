import type { PlayerEntry } from "../feed/protocol";
import type { Translator } from "../i18n";

export const PLAYERS_POLL_MS = 5_000;

export interface PlayerChooserOptions {
  readonly t: Translator;
  readonly current: () => string | null;
  readonly list: () => Promise<readonly PlayerEntry[]>;
  readonly onChoose: (playerId: string | null) => Promise<boolean>;
  readonly onClose: () => void;
  readonly locked: boolean;
  readonly followApp?: boolean;
  readonly missing?: () => boolean;
  readonly pollMs?: number;
}

export interface PlayerRow {
  readonly playerId: string | null;
  readonly name: string;
  readonly playing: boolean;
  readonly missing: boolean;
}

export function playerRows(players: readonly PlayerEntry[], current: string | null, followName: string): PlayerRow[] {
  const rows: PlayerRow[] = [{ playerId: null, name: followName, playing: false, missing: false }];
  for (const player of players) rows.push({ ...player, missing: false });
  if (current !== null && !players.some((p) => p.playerId === current)) rows.push({ playerId: current, name: current, playing: false, missing: true });
  return rows;
}

let nextChooserId = 0;

export class PlayerChooser {
  readonly element: HTMLElement;
  private readonly group: HTMLElement;
  private readonly message: HTMLElement;
  private readonly name = `player-choice-${nextChooserId++}`;
  private players: readonly PlayerEntry[] = [];
  private loaded = false;
  private busy = false;
  private pendingId: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private signature: string | null = null;
  private rowElements = new Map<string, HTMLElement>();

  constructor(private readonly options: PlayerChooserOptions) {
    const { t } = options;
    const panel = document.createElement("section");
    panel.className = "panel players-panel";
    panel.setAttribute("role", "dialog");
    const heading = document.createElement("h2");
    heading.id = `${this.name}-title`;
    heading.textContent = t.t("players.title");
    panel.setAttribute("aria-labelledby", heading.id);
    panel.tabIndex = -1;
    this.group = document.createElement("div");
    this.group.className = "players-list";
    this.group.setAttribute("role", "radiogroup");
    this.group.setAttribute("aria-labelledby", heading.id);
    this.group.tabIndex = -1;
    this.message = document.createElement("p");
    this.message.className = "players-message";
    this.message.setAttribute("role", "status");
    const parts: HTMLElement[] = [heading];
    if (options.locked) {
      const note = document.createElement("p");
      note.className = "players-note";
      note.textContent = t.t("players.locked");
      parts.push(note);
    }
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = t.t("players.close");
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      this.close();
    });
    panel.append(...parts, this.group, this.message, close);
    this.element = panel;
    this.render();
    void this.refresh();
    queueMicrotask(() => (this.group.querySelector<HTMLInputElement>("input:checked") ?? panel).focus());
  }

  async refresh(): Promise<void> {
    if (this.closed) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    try {
      this.players = await this.options.list();
      if (!this.loaded && !this.busy) this.message.textContent = "";
      this.loaded = true;
    } catch (error) {
      if (!this.loaded) this.message.textContent = this.options.t.t("players.failed", errorText(error));
    }
    if (this.closed) return;
    this.render();
    this.timer = setTimeout(() => void this.refresh(), this.options.pollMs ?? PLAYERS_POLL_MS);
  }

  close(): void {
    if (this.closed) return;
    this.dispose();
    this.options.onClose();
  }

  dispose(): void {
    this.closed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private render(): void {
    const { t } = this.options;
    const current = this.options.current();
    const checked = this.busy ? this.pendingId : this.options.missing?.() ? undefined : current;
    const rows = playerRows(this.players, current, t.t(this.options.followApp ? "players.follow_app" : "players.follow"));
    if (!this.loaded && !this.message.textContent) this.message.textContent = t.t("players.loading");
    const signature = JSON.stringify([rows, checked === undefined ? 0 : checked]);
    if (signature === this.signature) return;
    this.signature = signature;
    const active = document.activeElement;
    const hadFocus = active instanceof HTMLElement && this.group.contains(active);
    const keep = new Map<string, HTMLElement>();
    rows.forEach((row, index) => {
      const key = rowKey(row.playerId);
      const label = this.rowElements.get(key) ?? this.createRow(row.playerId);
      this.updateRow(label, row, index, checked);
      keep.set(key, label);
      const at = this.group.children[index];
      if (at !== label) this.group.insertBefore(label, at ?? null);
    });
    for (const [key, label] of this.rowElements) if (!keep.has(key)) label.remove();
    this.rowElements = keep;
    if (hadFocus && !active.isConnected) (this.group.querySelector<HTMLInputElement>("input:checked") ?? this.group).focus();
  }

  private createRow(playerId: string | null): HTMLElement {
    const label = document.createElement("label");
    label.className = "players-row";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = this.name;
    input.value = playerId ?? "";
    const text = document.createElement("span");
    text.className = "players-name";
    const detail = document.createElement("span");
    detail.className = "players-detail";
    const dot = document.createElement("span");
    dot.className = "players-dot";
    dot.setAttribute("aria-hidden", "true");
    input.addEventListener("change", () => {
      if (!input.checked) return;
      if (this.busy) {
        this.signature = null;
        this.render();
      } else void this.choose(playerId);
    });
    label.addEventListener("click", (event) => event.stopPropagation());
    const body = document.createElement("span");
    body.className = "players-body";
    body.append(text, detail);
    label.append(input, body, dot);
    return label;
  }

  private updateRow(label: HTMLElement, row: PlayerRow, index: number, checked: string | null | undefined): void {
    const { t } = this.options;
    const input = label.querySelector("input") as HTMLInputElement;
    const text = label.querySelector(".players-name") as HTMLElement;
    const detail = label.querySelector(".players-detail") as HTMLElement;
    const dot = label.querySelector(".players-dot") as HTMLElement;
    text.id = `${this.name}-name-${index}`;
    detail.id = `${this.name}-detail-${index}`;
    text.textContent = row.name;
    if (row.playerId === null) detail.textContent = t.t(this.options.followApp ? "players.follow_app_detail" : "players.follow_detail");
    else if (row.missing) detail.textContent = t.t("players.missing");
    else if (row.playing) detail.textContent = t.t("players.playing");
    else detail.textContent = "";
    input.setAttribute("aria-labelledby", text.id);
    if (detail.textContent) input.setAttribute("aria-describedby", detail.id);
    else input.removeAttribute("aria-describedby");
    input.checked = row.playerId === checked;
    label.classList.toggle("playing", row.playing);
    label.classList.toggle("missing", row.missing);
    dot.hidden = !row.playing;
  }

  private async choose(playerId: string | null): Promise<void> {
    const { t } = this.options;
    this.busy = true;
    this.pendingId = playerId;
    this.message.textContent = t.t("players.switching");
    this.render();
    try {
      const remembered = await this.options.onChoose(playerId);
      this.message.textContent = remembered ? "" : t.t("players.not_remembered");
    } catch (error) {
      this.message.textContent = overtaken(error) ? "" : t.t("players.choose_failed", errorText(error));
    } finally {
      this.busy = false;
      this.signature = null;
      if (!this.closed) this.render();
    }
  }
}

function rowKey(playerId: string | null): string {
  return playerId === null ? "" : `p:${playerId}`;
}

function overtaken(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "superseded";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
