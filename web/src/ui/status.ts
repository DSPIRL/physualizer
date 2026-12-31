import type { FeedState } from "../feed/client";
import { STATUS_DETAIL, type PhysualizerFeedState } from "../feed/physualizer";
import type { MessageArg, MessageKey, Translator } from "../i18n";

export type StatusLevel = "info" | "warning" | "error";

export interface StatusEntry {
  readonly key: MessageKey;
  readonly level: StatusLevel;
  readonly fatal?: boolean;
  readonly kiosk?: "always" | "sustained";
}

export const SUSTAINED_MS = 30_000;

export const STATUS = {
  connecting: { key: "status.connecting", level: "info", kiosk: "sustained" },
  reconnecting: { key: "status.reconnecting", level: "warning", kiosk: "sustained" },
  unreachable: { key: "status.unreachable", level: "error" },
  waiting: { key: "status.waiting", level: "info" },
  no_audio: { key: "status.no_audio", level: "info" },
  auth_failed: { key: "status.auth_failed", level: "error", kiosk: "always" },
  incompatible: { key: "status.incompatible", level: "error", kiosk: "always" },
  stopped: { key: "status.stopped", level: "warning" },
  no_feed: { key: "status.no_feed", level: "warning", kiosk: "always" },
  dev_feed_page: { key: "status.dev_feed_page", level: "warning", kiosk: "always" },
  framed: { key: "status.framed", level: "info" },
  frame_feed_failed: { key: "status.frame_feed_failed", level: "warning" },
  no_webgl2: { key: "status.no_webgl2", level: "error", fatal: true, kiosk: "always" },
  no_presets: { key: "status.no_presets", level: "error", fatal: true, kiosk: "always" },
  default_failed: { key: "status.default_failed", level: "error", fatal: true, kiosk: "always" },
  preset_failed: { key: "status.preset_failed", level: "warning" },
  preset_quarantined: { key: "status.preset_quarantined", level: "warning" },
  preset_rejected: { key: "status.preset_rejected", level: "warning" },
  store_unavailable: { key: "status.store_unavailable", level: "warning" },
  storage_failed: { key: "status.storage_failed", level: "error" },
  context_lost: { key: "status.context_lost", level: "warning" },
  context_restored: { key: "status.context_restored", level: "info" },
  no_preset_in_safe_mode: { key: "status.no_preset_in_safe_mode", level: "warning", kiosk: "always" },
  sync_saved: { key: "sync.saved", level: "info" },
  preset_saved: { key: "status.preset_saved", level: "info" },
} as const satisfies Record<string, StatusEntry>;

export type StatusId = keyof typeof STATUS;

export interface StatusMessage {
  readonly id: StatusId;
  readonly args?: readonly MessageArg[];
  readonly detail?: string;
}

export type StatusSlot = "feed" | "app" | "gpu" | "store";

const LEVEL_RANK: Record<StatusLevel, number> = { info: 0, warning: 1, error: 2 };

const DETAIL_KEYS: ReadonlyMap<string, MessageKey> = new Map<string, MessageKey>([
  ...Object.entries(STATUS_DETAIL).map(([code, text]): [string, MessageKey] => [text, `detail.${code}` as MessageKey]),
  ["Waiting for playback", "detail.waiting_for_playback"],
  ["Playback stopped", "detail.playback_stopped"],
]);

export function detailText(t: Translator, detail: string): string {
  const key = DETAIL_KEYS.get(detail);
  return key ? t.t(key) : detail;
}

export function statusText(t: Translator, message: StatusMessage): string {
  const head = t.t(STATUS[message.id].key, ...(message.args ?? []));
  if (!message.detail) return head;
  const detail = detailText(t, message.detail);
  return detail === head ? head : `${head}\n${detail}`;
}

export function feedStatus(state: FeedState | PhysualizerFeedState, detail: string | undefined, streamedBefore: boolean): StatusMessage | null {
  switch (state) {
    case "streaming":
      return null;
    case "connecting":
      return { id: streamedBefore ? "reconnecting" : "connecting" };
    case "waiting":
      if (detail === STATUS_DETAIL["external"]) return { id: "no_audio" };
      return detail && detail !== "Waiting for playback" ? { id: "waiting", detail } : { id: "waiting" };
    case "auth_failed":
    case "incompatible":
      return detail ? { id: state, detail } : { id: state };
    case "stopped":
      return { id: "stopped" };
  }
}

interface Notice {
  readonly message: StatusMessage;
  readonly until: number;
}

const kioskKind = (message: StatusMessage | undefined): StatusEntry["kiosk"] =>
  message ? (STATUS[message.id] as StatusEntry).kiosk : undefined;

export class StatusBoard {
  private readonly slots = new Map<StatusSlot, StatusMessage>();
  private readonly since = new Map<StatusSlot, number>();
  private notices: Notice[] = [];

  set(slot: StatusSlot, message: StatusMessage | null, nowMs = performance.now()): void {
    const previous = this.slots.get(slot);
    const continues = !!message && (message.id === previous?.id || (kioskKind(message) === "sustained" && kioskKind(previous) === "sustained"));
    if (!continues) this.since.set(slot, nowMs);
    if (message) this.slots.set(slot, message);
    else this.slots.delete(slot);
  }

  get(slot: StatusSlot): StatusMessage | null {
    return this.slots.get(slot) ?? null;
  }

  notice(message: StatusMessage, nowMs: number, durationMs = 8_000): void {
    this.notices = [...this.notices.filter((n) => n.message.id !== message.id), { message, until: nowMs + durationMs }];
  }

  get fatal(): StatusMessage | null {
    return [...this.slots.values()].find((m) => (STATUS[m.id] as StatusEntry).fatal) ?? null;
  }

  kiosk(nowMs: number): StatusMessage | null {
    const shown: StatusMessage[] = [];
    for (const [slot, message] of this.slots) {
      const kind = kioskKind(message);
      if (kind === "always") shown.push(message);
      else if (kind === "sustained" && nowMs - (this.since.get(slot) ?? nowMs) >= SUSTAINED_MS) shown.push({ id: "unreachable" });
    }
    return shown.sort((a, b) => LEVEL_RANK[STATUS[b.id].level] - LEVEL_RANK[STATUS[a.id].level])[0] ?? null;
  }

  current(nowMs: number): StatusMessage | null {
    this.notices = this.notices.filter((n) => n.until > nowMs);
    const persistent = [...this.slots.values()].sort((a, b) => LEVEL_RANK[STATUS[b.id].level] - LEVEL_RANK[STATUS[a.id].level]);
    const top = persistent[0];
    const notice = this.notices.at(-1)?.message;
    if (top && (!notice || LEVEL_RANK[STATUS[top.id].level] > LEVEL_RANK[STATUS[notice.id].level])) return top;
    return notice ?? top ?? null;
  }
}
