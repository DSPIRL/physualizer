import type { Translator } from "../i18n";
import { icon } from "../ui/icons";
import { SHADER_TABS, type ShaderTab, type WorkspaceTab } from "./diagnostics";

export interface TabState {
  readonly layer: boolean | null;
  readonly errors: number;
}

export const isShaderTab = (tab: WorkspaceTab): tab is ShaderTab => (SHADER_TABS as readonly string[]).includes(tab);

export function tabState(tab: WorkspaceTab, hasLayer: (tab: ShaderTab) => boolean, counts: Readonly<Partial<Record<WorkspaceTab, number>>>): TabState {
  return { layer: isShaderTab(tab) ? hasLayer(tab) : null, errors: counts[tab] ?? 0 };
}

function span(className: string, text?: string): HTMLSpanElement {
  const node = document.createElement("span");
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function renderTab(button: HTMLButtonElement, label: string, state: TabState, t: Translator): void {
  const parts: HTMLElement[] = [];
  if (state.layer !== null) {
    const text = t.t(state.layer ? "studio.layer_on" : "studio.layer_off", label);
    const dot = span("layer-dot");
    dot.dataset["layer"] = state.layer ? "on" : "off";
    parts.push(dot, span("tab-label", label), span("visually-hidden", `, ${text}`));
  } else parts.push(span("tab-label", label));
  if (state.errors > 0) {
    const count = span("tab-count", String(state.errors));
    count.setAttribute("aria-hidden", "true");
    parts.push(count, span("visually-hidden", `, ${t.plural("studio.tab_problems", state.errors)}`));
  }
  button.replaceChildren(...parts);
  button.title = state.layer === null ? "" : t.t(state.layer ? "studio.layer_on" : "studio.layer_off", label);
  button.classList.toggle("has-errors", state.errors > 0);
  button.dataset["layer"] = state.layer === null ? "" : state.layer ? "on" : "off";
}

export class PreviewFrame {
  readonly element: HTMLElement;
  readonly label: HTMLElement;
  readonly safe: HTMLElement;

  constructor(canvas: HTMLCanvasElement, t: Translator) {
    this.element = document.createElement("div");
    this.element.className = "preview-frame";
    this.label = span("preview-label");
    this.label.append(icon("alert", { size: 14 }), span("", t.t("studio.last_valid")));
    this.label.hidden = true;
    this.label.setAttribute("role", "status");
    this.safe = span("preview-label preview-safe");
    this.safe.append(icon("shield", { size: 14 }), span("", t.t("hud.safe_required")));
    this.safe.hidden = true;
    this.element.append(canvas, this.label, this.safe);
  }

  setSafeRequired(required: boolean): void {
    this.safe.hidden = !required;
  }

  get stale(): boolean {
    return !this.label.hidden;
  }

  setStale(stale: boolean): void {
    this.label.hidden = !stale;
    this.element.classList.toggle("stale", stale);
  }
}

export interface BannerAction {
  readonly label: string;
  readonly run: () => void;
}

export interface BannerContent {
  readonly topic: string;
  readonly tone: "info" | "warn";
  readonly text: string;
  readonly actions?: readonly BannerAction[];
  readonly onDismiss?: () => void;
  readonly dismissible?: boolean;
}

export function waitingBanner(t: Translator, onStop: () => void): BannerContent {
  return {
    topic: "waiting",
    tone: "info",
    text: t.t("studio.waiting_preset"),
    actions: [{ label: t.t("studio.stop_waiting"), run: onStop }],
    dismissible: false,
  };
}

export class Banner {
  readonly element: HTMLElement;
  private readonly text: HTMLElement;
  private readonly actions: HTMLElement;
  private current: BannerContent | null = null;
  private readonly dismiss: HTMLButtonElement;

  constructor(t: Translator) {
    this.element = document.createElement("div");
    this.element.className = "studio-banner";
    this.element.setAttribute("role", "status");
    this.element.hidden = true;
    this.text = span("banner-text");
    this.actions = span("banner-actions");
    const dismiss = document.createElement("button");
    this.dismiss = dismiss;
    dismiss.type = "button";
    dismiss.className = "icon-button banner-dismiss";
    dismiss.setAttribute("aria-label", t.t("studio.dismiss"));
    dismiss.title = t.t("studio.dismiss");
    dismiss.append(icon("close", { size: 16 }));
    dismiss.addEventListener("click", () => {
      const content = this.current;
      if (content?.dismissible === false) return;
      this.hide();
      content?.onDismiss?.();
    });
    this.element.append(icon("info", { size: 16 }), this.text, this.actions, dismiss);
  }

  get topic(): string | null {
    return this.current?.topic ?? null;
  }

  show(content: BannerContent): void {
    this.current = content;
    this.element.dataset["tone"] = content.tone;
    this.dismiss.hidden = content.dismissible === false;
    this.text.textContent = content.text;
    this.actions.replaceChildren(
      ...(content.actions ?? []).map((action) => {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = action.label;
        button.addEventListener("click", () => {
          if (this.current === content) action.run();
        });
        return button;
      }),
    );
    this.element.hidden = false;
  }

  hide(topic?: string): void {
    if (topic !== undefined && this.current?.topic !== topic) return;
    this.current = null;
    this.element.hidden = true;
    this.actions.replaceChildren();
  }
}

export function stepTab(count: number, index: number, key: string): number | null {
  if (count === 0) return null;
  if (key === "ArrowRight") return (index + 1) % count;
  if (key === "ArrowLeft") return (index - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

export class TabStrip<T extends string> {
  readonly element: HTMLElement;
  private readonly buttons = new Map<T, HTMLButtonElement>();
  private readonly rendered = new Map<T, string>();
  private selectedTab: T | null = null;

  constructor(
    tabs: readonly T[],
    private readonly idPrefix: string,
    onSelect: (tab: T) => void,
  ) {
    this.element = document.createElement("div");
    this.element.className = "tabs";
    this.element.setAttribute("role", "tablist");
    for (const tab of tabs) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "tab";
      button.id = this.id(tab);
      button.tabIndex = -1;
      button.setAttribute("role", "tab");
      button.setAttribute("aria-selected", "false");
      button.addEventListener("click", () => onSelect(tab));
      this.buttons.set(tab, button);
      this.element.append(button);
    }
    this.element.addEventListener("keydown", (event) => {
      const order = [...this.buttons.keys()];
      const index = order.findIndex((tab) => this.buttons.get(tab) === event.target);
      if (index < 0 || event.altKey || event.ctrlKey || event.metaKey) return;
      const next = stepTab(order.length, index, event.key);
      if (next === null) return;
      event.preventDefault();
      const tab = order[next];
      if (tab === undefined) return;
      onSelect(tab);
      this.buttons.get(tab)?.focus();
    });
  }

  id(tab: T): string {
    return `${this.idPrefix}-${tab}`;
  }

  button(tab: T): HTMLButtonElement | undefined {
    return this.buttons.get(tab);
  }

  get selected(): T | null {
    return this.selectedTab;
  }

  select(tab: T): void {
    this.selectedTab = tab;
    for (const [key, button] of this.buttons) {
      const on = key === tab;
      button.setAttribute("aria-selected", String(on));
      button.tabIndex = on ? 0 : -1;
    }
  }

  render(tab: T, label: string, state: TabState, t: Translator): boolean {
    const button = this.buttons.get(tab);
    const key = `${label}|${state.layer}|${state.errors}`;
    if (!button || this.rendered.get(tab) === key) return false;
    this.rendered.set(tab, key);
    renderTab(button, label, state, t);
    return true;
  }
}
