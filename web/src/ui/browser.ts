import type { MessageKey, Translator } from "../i18n";
import type { Intensity } from "../preset/format";
import type { PresetEntry } from "../preset/runtime";
import { coarsePointer } from "./dialog";
import { icon } from "./icons";

export interface BrowserOptions {
  readonly t: Translator;
  readonly entries: () => readonly PresetEntry[];
  readonly favourites: () => ReadonlySet<string>;
  readonly activeId: () => string | null;
  readonly onSelect: (id: string) => void;
  readonly onClose: () => void;
  readonly canManage?: () => boolean;
  readonly onImport?: (file: File) => Promise<string>;
  readonly onExport?: (id: string) => Promise<void>;
  readonly onDelete?: (id: string) => Promise<void>;
  readonly canDelete?: (id: string) => boolean;
  readonly footer?: { readonly element: HTMLElement; refresh(): void };
}

export type PresetFilter = "all" | "favourites" | "bundled" | "custom";

const FILTERS: readonly PresetFilter[] = ["all", "favourites", "bundled", "custom"];

const FILTER_KEYS: Readonly<Record<PresetFilter, MessageKey>> = {
  all: "browser.filter_all",
  favourites: "browser.filter_favourites",
  bundled: "browser.filter_bundled",
  custom: "browser.filter_custom",
};

export function filterByKind(entries: readonly PresetEntry[], filter: PresetFilter, favourites: ReadonlySet<string>): readonly PresetEntry[] {
  switch (filter) {
    case "all":
      return entries;
    case "favourites":
      return entries.filter((entry) => favourites.has(entry.id));
    case "bundled":
      return entries.filter((entry) => entry.bundled);
    case "custom":
      return entries.filter((entry) => !entry.bundled);
  }
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const INTENSITY_KEYS: Readonly<Record<Intensity, MessageKey>> = {
  chill: "legacy.intensity_chill",
  energetic: "legacy.intensity_energetic",
  "high-flash": "legacy.intensity_high_flash",
};

const fold = (text: string): string => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

const searchText = new WeakMap<PresetEntry, string>();

function haystack(entry: PresetEntry): string {
  let text = searchText.get(entry);
  if (text === undefined) {
    const { meta } = entry.preset;
    text = fold([meta.name, meta.description ?? "", meta.author ?? "", ...(meta.tags ?? [])].join(" "));
    searchText.set(entry, text);
  }
  return text;
}

export function queryWords(query: string): string[] {
  return fold(query).split(/\s+/).filter(Boolean);
}

export function matchesQuery(entry: PresetEntry, words: readonly string[]): boolean {
  if (words.length === 0) return true;
  const text = haystack(entry);
  return words.every((word) => text.includes(word));
}

export function filterPresets(entries: readonly PresetEntry[], query: string): PresetEntry[] {
  const words = queryWords(query);
  return entries.filter((entry) => matchesQuery(entry, words));
}

export function stepIndex(count: number, index: number, key: string): number | null {
  if (count === 0) return null;
  switch (key) {
    case "ArrowDown":
      return index < 0 ? 0 : Math.min(count - 1, index + 1);
    case "ArrowUp":
      return index < 0 ? 0 : Math.max(0, index - 1);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    case "PageDown":
      return index < 0 ? 0 : Math.min(count - 1, index + 8);
    case "PageUp":
      return index < 0 ? 0 : Math.max(0, index - 8);
    default:
      return null;
  }
}

let nextId = 0;

export class PresetBrowser {
  readonly element: HTMLElement;
  private readonly search: HTMLInputElement;
  private readonly list: HTMLElement;
  private readonly count: HTMLElement;
  private readonly prefix = `preset-browser-${nextId++}`;
  private readonly chips: HTMLButtonElement[] = [];
  private readonly importButton: HTMLButtonElement;
  private readonly actions: HTMLElement;
  private readonly error: HTMLElement;
  private shown: PresetEntry[] = [];
  private active = -1;
  private filter: PresetFilter = "all";
  private confirming: string | null = null;
  private busy = false;

  constructor(private readonly options: BrowserOptions) {
    const { t } = options;
    const panel = document.createElement("section");
    panel.className = "drawer drawer-left preset-browser";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", t.t("browser.title"));
    panel.addEventListener("pointerdown", (event) => event.stopPropagation());
    panel.addEventListener("keydown", (event) => this.onKey(event));
    const header = document.createElement("header");
    header.className = "drawer-header";
    const heading = document.createElement("h2");
    heading.textContent = t.t("browser.title");
    const close = document.createElement("button");
    close.type = "button";
    close.className = "icon-button";
    close.title = t.t("browser.close");
    close.setAttribute("aria-label", t.t("browser.close"));
    close.append(icon("close"));
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      options.onClose();
    });
    const file = document.createElement("input");
    file.type = "file";
    file.accept = ".json,application/json";
    file.hidden = true;
    file.addEventListener("change", () => {
      const chosen = file.files?.[0];
      file.value = "";
      if (chosen) void this.importFile(chosen);
    });
    this.importButton = document.createElement("button");
    this.importButton.type = "button";
    this.importButton.className = "icon-button";
    this.importButton.title = t.t("browser.import");
    this.importButton.setAttribute("aria-label", t.t("browser.import"));
    this.importButton.append(icon("upload"));
    this.importButton.addEventListener("click", () => file.click());
    header.append(heading, this.importButton, close);
    this.search = document.createElement("input");
    this.search.type = "search";
    this.search.className = "browser-search";
    this.search.placeholder = t.t("browser.search");
    this.search.setAttribute("aria-label", t.t("browser.search"));
    this.search.setAttribute("role", "combobox");
    this.search.setAttribute("aria-expanded", "true");
    this.search.setAttribute("aria-autocomplete", "list");
    this.search.setAttribute("aria-controls", `${this.prefix}-list`);
    this.search.autocomplete = "off";
    this.search.addEventListener("input", () => this.render(null));
    const chips = document.createElement("div");
    chips.className = "browser-filters";
    chips.setAttribute("role", "group");
    chips.setAttribute("aria-label", t.t("browser.filters"));
    for (const filter of FILTERS) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "chip-toggle";
      chip.dataset["filter"] = filter;
      chip.textContent = t.t(FILTER_KEYS[filter]);
      chip.addEventListener("click", () => this.setFilter(filter));
      this.chips.push(chip);
      chips.append(chip);
    }
    this.count = document.createElement("p");
    this.count.className = "browser-count";
    this.count.setAttribute("aria-live", "polite");
    this.list = document.createElement("ul");
    this.list.id = `${this.prefix}-list`;
    this.list.className = "browser-list";
    this.list.setAttribute("role", "listbox");
    this.list.setAttribute("aria-label", t.t("browser.title"));
    this.actions = document.createElement("div");
    this.actions.className = "browser-actions";
    this.error = document.createElement("p");
    this.error.className = "browser-error";
    this.error.setAttribute("role", "alert");
    this.error.hidden = true;
    panel.append(header, this.search, chips, this.count, this.list, this.actions, this.error);
    if (options.footer) panel.append(options.footer.element);
    panel.append(file);
    this.element = panel;
    this.render(options.activeId());
    queueMicrotask(() => (coarsePointer() ? panel : this.search).focus());
  }

  get query(): string {
    return this.search.value;
  }

  get highlighted(): string | null {
    return this.shown[this.active]?.id ?? null;
  }

  get filterKind(): PresetFilter {
    return this.filter;
  }

  refresh(): void {
    this.options.footer?.refresh();
    this.render(this.highlighted);
  }

  setFilter(filter: PresetFilter): void {
    this.filter = filter;
    this.render(this.highlighted);
  }

  private manageable(entry: PresetEntry | undefined): entry is PresetEntry {
    return !!entry && !entry.bundled && this.options.canManage?.() === true;
  }

  private showError(error: unknown): void {
    this.error.textContent = error === null ? "" : errorText(error);
    this.error.hidden = error === null;
  }

  private async run(task: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.showError(null);
    this.renderActions();
    try {
      await task();
    } catch (error) {
      this.showError(error);
    } finally {
      this.busy = false;
      this.renderActions();
    }
  }

  private async importFile(file: File): Promise<void> {
    const onImport = this.options.onImport;
    if (!onImport) return;
    await this.run(async () => {
      const id = await onImport(file);
      this.filter = "all";
      this.search.value = "";
      this.render(id);
    });
  }

  private button(text: string, onClick: () => void, className = ""): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = text;
    button.disabled = this.busy;
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    return button;
  }

  private renderActions(focus: "confirm" | "delete" | null = null): void {
    const { t } = this.options;
    const entry = this.shown[this.active];
    this.importButton.hidden = !this.options.onImport || this.options.canManage?.() !== true;
    if (!this.manageable(entry)) {
      this.confirming = null;
      this.actions.hidden = true;
      this.actions.replaceChildren();
      return;
    }
    this.actions.hidden = false;
    const name = entry.preset.meta.name;
    if (this.confirming === entry.id) {
      const question = document.createElement("span");
      question.className = "browser-actions-text";
      question.textContent = t.t("browser.delete_confirm", name);
      const cancel = this.button(t.t("browser.cancel"), () => {
        this.confirming = null;
        this.renderActions("delete");
      });
      const remove = this.button(
        t.t("browser.delete"),
        () => {
          const onDelete = this.options.onDelete;
          if (!onDelete) return;
          void this.run(async () => {
            await onDelete(entry.id);
            this.confirming = null;
            (coarsePointer() ? this.element : this.search).focus();
          });
        },
        "danger",
      );
      this.actions.replaceChildren(question, cancel, remove);
      if (focus === "confirm") cancel.focus();
      return;
    }
    const label = document.createElement("span");
    label.className = "browser-actions-text";
    label.textContent = name;
    const buttons: HTMLButtonElement[] = [];
    const onExport = this.options.onExport;
    if (onExport) buttons.push(this.button(t.t("browser.export"), () => void this.run(() => onExport(entry.id))));
    let remove: HTMLButtonElement | null = null;
    if (this.options.onDelete && this.options.canDelete?.(entry.id) !== false) {
      remove = this.button(t.t("browser.delete"), () => {
        this.confirming = entry.id;
        this.renderActions("confirm");
      });
      buttons.push(remove);
    }
    this.actions.replaceChildren(label, ...buttons);
    if (focus === "delete") remove?.focus();
  }

  private onKey(event: KeyboardEvent): void {
    const inSearch = event.target === this.search;
    if (!inSearch && (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement)) return;
    if (this.options.footer?.element.contains(event.target as Node)) return;
    if (event.target instanceof HTMLButtonElement && (event.key === "Enter" || event.key === " ")) return;
    if (!inSearch && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      this.search.focus();
      return;
    }
    if (inSearch && this.search.value && (event.key === "Home" || event.key === "End")) return;
    if (event.key === "Enter") {
      event.preventDefault();
      const id = this.highlighted;
      if (id) this.choose(id);
      return;
    }
    const next = stepIndex(this.shown.length, this.active, event.key);
    if (next === null) return;
    event.preventDefault();
    this.highlight(next);
  }

  private choose(id: string): void {
    this.options.onSelect(id);
    this.render(id);
  }

  private highlight(index: number): void {
    if (this.shown[index]?.id !== this.confirming) this.confirming = null;
    this.active = index;
    const items = this.list.children;
    for (let i = 0; i < items.length; i++) items[i]?.setAttribute("aria-selected", String(i === index));
    const item = items[index] as HTMLElement | undefined;
    if (item) {
      this.search.setAttribute("aria-activedescendant", item.id);
      item.scrollIntoView?.({ block: "nearest" });
    } else this.search.removeAttribute("aria-activedescendant");
    this.renderActions();
  }

  private render(keep: string | null): void {
    const { t } = this.options;
    const favourites = this.options.favourites();
    this.shown = filterPresets(filterByKind(this.options.entries(), this.filter, favourites), this.search.value);
    for (const chip of this.chips) chip.setAttribute("aria-pressed", String(chip.dataset["filter"] === this.filter));
    const activeId = this.options.activeId();
    this.list.replaceChildren(
      ...this.shown.map((entry, index) => {
        const item = document.createElement("li");
        item.id = `${this.prefix}-${index}`;
        item.className = "browser-item";
        item.setAttribute("role", "option");
        item.dataset["id"] = entry.id;
        if (entry.id === activeId) item.classList.add("current");
        const top = document.createElement("span");
        top.className = "browser-row";
        const name = document.createElement("span");
        name.className = "browser-name";
        name.textContent = entry.preset.meta.name;
        top.append(name);
        if (favourites.has(entry.id)) {
          const star = icon("starFilled", { className: "browser-favourite" });
          star.setAttribute("aria-hidden", "false");
          star.setAttribute("role", "img");
          star.setAttribute("aria-label", t.t("browser.favourite"));
          top.append(star);
        }
        const intensity = entry.preset.meta.intensity;
        if (intensity) {
          const badge = document.createElement("span");
          badge.className = `badge badge-${intensity}`;
          badge.textContent = t.t(INTENSITY_KEYS[intensity]);
          top.append(badge);
        }
        if (entry.id === activeId) {
          const now = document.createElement("span");
          now.className = "browser-current";
          now.textContent = t.t("browser.current");
          top.append(now);
        }
        item.append(top);
        const description = entry.preset.meta.description;
        if (description) {
          const text = document.createElement("span");
          text.className = "browser-description";
          text.textContent = description;
          item.append(text);
        }
        item.addEventListener("click", (event) => {
          event.stopPropagation();
          this.highlight(index);
          this.choose(entry.id);
        });
        return item;
      }),
    );
    this.count.textContent = this.shown.length ? t.plural("browser.count", this.shown.length) : t.t("browser.empty");
    const kept = keep === null ? -1 : this.shown.findIndex((e) => e.id === keep);
    this.highlight(kept >= 0 ? kept : this.shown.length ? 0 : -1);
  }
}
