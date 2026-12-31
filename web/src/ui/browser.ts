import type { MessageKey, Translator } from "../i18n";
import type { Intensity } from "../preset/format";
import type { PresetEntry } from "../preset/runtime";
import { icon } from "./icons";

export interface BrowserOptions {
  readonly t: Translator;
  readonly entries: () => readonly PresetEntry[];
  readonly favourites: () => ReadonlySet<string>;
  readonly activeId: () => string | null;
  readonly onSelect: (id: string) => void;
  readonly onClose: () => void;
}

const INTENSITY_KEYS: Readonly<Record<Intensity, MessageKey>> = {
  chill: "legacy.intensity_chill",
  energetic: "legacy.intensity_energetic",
  "high-flash": "legacy.intensity_high_flash",
};

const fold = (text: string): string => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

export function matchesQuery(entry: PresetEntry, query: string): boolean {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const { meta } = entry.preset;
  const haystack = fold([meta.name, meta.description ?? "", meta.author ?? "", ...(meta.tags ?? [])].join(" "));
  return words.every((word) => haystack.includes(word));
}

export function filterPresets(entries: readonly PresetEntry[], query: string): PresetEntry[] {
  return entries.filter((entry) => matchesQuery(entry, query));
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
  private shown: PresetEntry[] = [];
  private active = -1;

  constructor(private readonly options: BrowserOptions) {
    const { t } = options;
    const panel = document.createElement("section");
    panel.className = "drawer drawer-left preset-browser";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", t.t("browser.title"));
    panel.addEventListener("pointerdown", (event) => event.stopPropagation());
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
    header.append(heading, close);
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
    this.search.addEventListener("keydown", (event) => this.onKey(event));
    this.count = document.createElement("p");
    this.count.className = "browser-count";
    this.count.setAttribute("aria-live", "polite");
    this.list = document.createElement("ul");
    this.list.id = `${this.prefix}-list`;
    this.list.className = "browser-list";
    this.list.setAttribute("role", "listbox");
    this.list.setAttribute("aria-label", t.t("browser.title"));
    this.list.addEventListener("keydown", (event) => {
      if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) this.search.focus();
    });
    panel.append(header, this.search, this.count, this.list);
    this.element = panel;
    this.render(options.activeId());
    queueMicrotask(() => this.search.focus());
  }

  get query(): string {
    return this.search.value;
  }

  get highlighted(): string | null {
    return this.shown[this.active]?.id ?? null;
  }

  refresh(): void {
    this.render(this.highlighted);
  }

  private onKey(event: KeyboardEvent): void {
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
    this.active = index;
    const items = this.list.children;
    for (let i = 0; i < items.length; i++) items[i]?.setAttribute("aria-selected", String(i === index));
    const item = items[index] as HTMLElement | undefined;
    if (item) {
      this.search.setAttribute("aria-activedescendant", item.id);
      item.scrollIntoView?.({ block: "nearest" });
    } else this.search.removeAttribute("aria-activedescendant");
  }

  private render(keep: string | null): void {
    const { t } = this.options;
    this.shown = filterPresets(this.options.entries(), this.search.value);
    const favourites = this.options.favourites();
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
    this.count.textContent = this.shown.length ? t.t("browser.count", this.shown.length) : t.t("browser.empty");
    const kept = keep === null ? -1 : this.shown.findIndex((e) => e.id === keep);
    this.highlight(kept >= 0 ? kept : this.shown.length ? 0 : -1);
  }
}
