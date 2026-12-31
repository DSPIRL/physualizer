import { Draft, type DraftStore, type PutResult } from "./draft";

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

  persistTo(drafts: DraftStore): PutResult | "skipped" {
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
