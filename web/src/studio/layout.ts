import type { Translator } from "../i18n";
import { icon } from "../ui/icons";
import { type EditorTab, SHADER_TABS, type ShaderTab } from "./diagnostics";

export interface TabState {
  readonly layer: boolean | null;
  readonly errors: number;
}

export const isShaderTab = (tab: EditorTab): tab is ShaderTab => (SHADER_TABS as readonly string[]).includes(tab);

export function tabState(tab: EditorTab, hasLayer: (tab: ShaderTab) => boolean, counts: Readonly<Record<EditorTab, number>>): TabState {
  return { layer: isShaderTab(tab) ? hasLayer(tab) : null, errors: counts[tab] };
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

  constructor(canvas: HTMLCanvasElement, t: Translator) {
    this.element = document.createElement("div");
    this.element.className = "preview-frame";
    this.label = span("preview-label");
    this.label.append(icon("alert", { size: 14 }), span("", t.t("studio.last_valid")));
    this.label.hidden = true;
    this.label.setAttribute("role", "status");
    this.element.append(canvas, this.label);
  }

  get stale(): boolean {
    return !this.label.hidden;
  }

  setStale(stale: boolean): void {
    this.label.hidden = !stale;
    this.element.classList.toggle("stale", stale);
  }
}

export type BannerKind = "recovered" | "broken";

export class RecoveryBanner {
  readonly element: HTMLElement;
  private readonly text: HTMLElement;
  private readonly action: HTMLButtonElement;
  private readonly dismiss: HTMLButtonElement;
  private onAction: () => void = () => undefined;

  constructor(private readonly t: Translator) {
    this.element = document.createElement("div");
    this.element.className = "studio-banner";
    this.element.setAttribute("role", "status");
    this.element.hidden = true;
    this.text = span("banner-text");
    this.action = document.createElement("button");
    this.action.type = "button";
    this.action.addEventListener("click", () => this.onAction());
    this.dismiss = document.createElement("button");
    this.dismiss.type = "button";
    this.dismiss.className = "icon-button";
    this.dismiss.setAttribute("aria-label", t.t("studio.dismiss"));
    this.dismiss.title = t.t("studio.dismiss");
    this.dismiss.append(icon("close", { size: 16 }));
    this.dismiss.addEventListener("click", () => this.hide());
    this.element.append(icon("info", { size: 16 }), this.text, this.action, this.dismiss);
  }

  get kind(): BannerKind | null {
    return this.element.hidden ? null : (this.element.dataset["kind"] as BannerKind);
  }

  show(kind: BannerKind, onAction: () => void): void {
    this.onAction = onAction;
    this.element.dataset["kind"] = kind;
    this.text.textContent = this.t.t(kind === "broken" ? "studio.recovered_broken" : "studio.recovered");
    this.action.textContent = this.t.t(kind === "broken" ? "studio.discard_draft" : "studio.revert");
    this.element.hidden = false;
  }

  hide(): void {
    this.element.hidden = true;
    this.onAction = () => undefined;
  }
}
