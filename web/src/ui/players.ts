import type { PlayerEntry } from "../feed/protocol";
import type { Translator } from "../i18n";

export const PLAYERS_POLL_MS = 5_000;

export interface PlayerChooserOptions {
  readonly t: Translator;
  readonly current: () => string | null;
  readonly list: () => Promise<readonly PlayerEntry[]>;
  readonly onChoose: (playerId: string | null) => Promise<void>;
  readonly onClose: () => void;
  readonly locked: boolean;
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
      this.loaded = true;
      if (!this.busy) this.message.textContent = "";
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
    const checked = this.busy ? this.pendingId : current;
    const rows = playerRows(this.players, current, t.t("players.follow"));
    const focused = this.group.contains(document.activeElement) ? (document.activeElement as HTMLInputElement).value : null;
    const labels = rows.map((row) => this.row(row, checked));
    this.group.replaceChildren(...labels);
    if (!this.loaded && !this.message.textContent) this.message.textContent = t.t("players.loading");
    if (focused !== null) this.group.querySelector<HTMLInputElement>(`input[value="${CSS.escape(focused)}"]`)?.focus();
  }

  private row(row: PlayerRow, checked: string | null): HTMLElement {
    const { t } = this.options;
    const label = document.createElement("label");
    label.className = "players-row";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = this.name;
    input.value = row.playerId ?? "";
    input.checked = row.playerId === checked;
    const text = document.createElement("span");
    text.className = "players-name";
    text.textContent = row.name;
    const descriptionId = `${this.name}-${row.playerId === null ? "follow" : encodeURIComponent(row.playerId)}`;
    const detail = document.createElement("span");
    detail.className = "players-detail";
    detail.id = descriptionId;
    if (row.playerId === null) detail.textContent = t.t("players.follow_detail");
    else if (row.missing) detail.textContent = t.t("players.missing");
    else if (row.playing) detail.textContent = t.t("players.playing");
    label.classList.toggle("playing", row.playing);
    label.classList.toggle("missing", row.missing);
    if (detail.textContent) input.setAttribute("aria-describedby", descriptionId);
    input.addEventListener("change", () => {
      if (!input.checked) return;
      if (this.busy) this.render();
      else void this.choose(row.playerId);
    });
    label.addEventListener("click", (event) => event.stopPropagation());
    const body = document.createElement("span");
    body.className = "players-body";
    body.append(text, detail);
    label.append(input, body);
    if (row.playing) {
      const dot = document.createElement("span");
      dot.className = "players-dot";
      dot.setAttribute("aria-hidden", "true");
      label.append(dot);
    }
    return label;
  }

  private async choose(playerId: string | null): Promise<void> {
    const { t } = this.options;
    this.busy = true;
    this.pendingId = playerId;
    this.message.textContent = t.t("players.switching");
    this.render();
    try {
      await this.options.onChoose(playerId);
      this.message.textContent = "";
    } catch (error) {
      this.message.textContent = t.t("players.choose_failed", errorText(error));
    } finally {
      this.busy = false;
      if (!this.closed) this.render();
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
