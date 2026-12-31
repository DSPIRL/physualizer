import type { PhysualizerFeedState } from "../feed/physualizer";
import { Draft, type DraftStore, type PutResult, type StoredDraft } from "./draft";

type Json = Record<string, unknown>;

export interface DocumentStamp {
  readonly doc: number;
  readonly revision: number;
  readonly baseId: string | null;
  readonly json: string;
}

export type SaveSettlement = "current" | "edited" | "stale";

const clone = (value: unknown): Json => structuredClone(value) as Json;

export class StudioDocument {
  private sequence = 0;
  private revisionCount = 0;
  baseId: string | null = null;
  base: Json;
  draft: Draft;
  dirty = false;
  locked = false;

  constructor(preset: unknown) {
    this.base = clone(preset);
    this.draft = new Draft(preset);
  }

  get revision(): number {
    return this.revisionCount;
  }

  open(id: string | null, preset: unknown): void {
    this.sequence++;
    this.revisionCount = 0;
    this.baseId = id;
    this.base = clone(preset);
    this.draft = new Draft(preset);
    this.dirty = false;
  }

  get editable(): boolean {
    return !this.locked && this.draft.editable;
  }

  persistTo(drafts: DraftStore): PersistResult {
    if (this.locked || !this.dirty || !this.baseId) return "skipped";
    return drafts.put(this.baseId, this.draft.json);
  }

  touch(): void {
    this.revisionCount++;
    this.dirty = true;
  }

  stamp(): DocumentStamp {
    return { doc: this.sequence, revision: this.revisionCount, baseId: this.baseId, json: this.draft.json };
  }

  settleSave(stamp: DocumentStamp, savedId: string, body: unknown, drafts: DraftStore): SaveSettlement {
    if (stamp.doc !== this.sequence) {
      if (stamp.baseId) drafts.clear(stamp.baseId, stamp.json);
      return "stale";
    }
    if (stamp.baseId && stamp.baseId !== savedId) drafts.clear(stamp.baseId);
    this.baseId = savedId;
    this.base = clone(body);
    if (stamp.revision !== this.revisionCount) return "edited";
    drafts.clear(savedId);
    this.dirty = false;
    return "current";
  }
}

export type PersistResult = PutResult | "skipped";

export function leaveIsSafe(result: PersistResult, doc: Pick<StudioDocument, "dirty" | "baseId">): boolean {
  if (result === "ok") return true;
  return result === "skipped" && !(doc.dirty && doc.baseId === null);
}

export class DraftKeeper {
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly doc: StudioDocument,
    private readonly drafts: DraftStore,
    private readonly delayMs: number,
    private readonly onPersist: (result: PersistResult) => void = () => undefined,
  ) {}

  get pending(): boolean {
    return this.timer !== null;
  }

  schedule(after: () => void): void {
    this.cancel();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.persist();
      after();
    }, this.delayMs);
  }

  persist(): PersistResult {
    const result = this.doc.persistTo(this.drafts);
    this.onPersist(result);
    return result;
  }

  flush(): PersistResult {
    this.cancel();
    return this.persist();
  }

  cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  discard(id: string | null): void {
    this.cancel();
    if (id) this.drafts.clear(id);
  }

  leave(): PersistResult {
    if (this.doc.dirty) return this.flush();
    this.cancel();
    return "skipped";
  }
}

export class ExternalDrafts {
  private held: StoredDraft | null = null;

  constructor(private readonly drafts: DraftStore) {}

  get latest(): StoredDraft | null {
    return this.held;
  }

  offer(record: StoredDraft): "new" | "updated" | "ignored" {
    if (this.held?.base === record.base) {
      if (record.savedAt <= this.held.savedAt) return "ignored";
      this.held = record;
      return "updated";
    }
    this.held = record;
    return "new";
  }

  take(): StoredDraft | null {
    const record = this.held;
    if (record) this.drafts.acknowledge(record);
    this.held = null;
    return record;
  }

  reset(): void {
    this.held = null;
  }
}

export type FeedOutcome = "ready" | "pending" | "needs_token" | "failed";

export function feedOutcome(state: PhysualizerFeedState): FeedOutcome {
  if (state === "streaming" || state === "waiting") return "ready";
  if (state === "connecting") return "pending";
  if (state === "auth_failed") return "needs_token";
  return "failed";
}
