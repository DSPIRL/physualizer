export function presetAddress(href: string, id: string | null): URL {
  const url = new URL(href);
  if (id === null) url.searchParams.delete("preset");
  else url.searchParams.set("preset", id);
  return url;
}

export function untitledAtRisk(doc: { readonly dirty: boolean; readonly baseId: string | null }): boolean {
  return doc.dirty && doc.baseId === null;
}

export class UnloadGuard {
  private active = false;
  private readonly warn = (event: Event) => {
    event.preventDefault();
    (event as BeforeUnloadEvent).returnValue = "";
  };

  constructor(private readonly target: Pick<EventTarget, "addEventListener" | "removeEventListener">) {}

  get armed(): boolean {
    return this.active;
  }

  sync(active: boolean): void {
    if (active === this.active) return;
    this.active = active;
    if (active) this.target.addEventListener("beforeunload", this.warn);
    else this.target.removeEventListener("beforeunload", this.warn);
  }
}
