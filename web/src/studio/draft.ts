import type { EditorTab, ShaderTab } from "./diagnostics";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

export function draftText(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}

export class Draft {
  private jsonText: string;
  private parsed: Json | null;

  constructor(value: unknown) {
    this.parsed = isObject(value) ? structuredClone(value) : null;
    this.jsonText = draftText(value);
  }

  get json(): string {
    return this.jsonText;
  }

  get value(): Json | null {
    return this.parsed;
  }

  get editable(): boolean {
    return this.parsed !== null;
  }

  get name(): string {
    const meta = this.parsed?.["meta"];
    const name = isObject(meta) ? meta["name"] : undefined;
    return typeof name === "string" ? name : "";
  }

  text(tab: EditorTab): string {
    if (tab === "json") return this.jsonText;
    if (tab === "code") {
      const code = this.parsed?.["code"];
      return typeof code === "string" ? code : "";
    }
    const shader = this.layer(tab)?.["shader"];
    return typeof shader === "string" ? shader : "";
  }

  hasLayer(tab: ShaderTab): boolean {
    return this.layer(tab) !== null;
  }

  setText(tab: EditorTab, text: string): boolean {
    if (tab === "json") {
      this.jsonText = text;
      try {
        const value: unknown = JSON.parse(text);
        this.parsed = isObject(value) ? value : null;
      } catch {
        this.parsed = null;
      }
      return this.parsed !== null;
    }
    const value = this.parsed;
    if (!value) return false;
    if (tab === "code") {
      if (text) value["code"] = text;
      else delete value["code"];
    } else this.setShader(value, tab, text);
    this.jsonText = draftText(value);
    return true;
  }

  setName(name: string): boolean {
    const value = this.parsed;
    if (!value) return false;
    value["meta"] = { ...(isObject(value["meta"]) ? value["meta"] : {}), name };
    this.jsonText = draftText(value);
    return true;
  }

  private layer(tab: ShaderTab): Json | null {
    const layers = this.parsed?.["layers"];
    const layer = isObject(layers) ? layers[tab] : undefined;
    return isObject(layer) ? layer : null;
  }

  private setShader(value: Json, tab: ShaderTab, text: string): void {
    const existing = value["layers"];
    const layers: Json = isObject(existing) ? existing : {};
    value["layers"] = layers;
    const layer = isObject(layers[tab]) ? layers[tab] : null;
    if (text) {
      if (layer) layer["shader"] = text;
      else layers[tab] = { shader: text };
      return;
    }
    if (!layer) return;
    if (tab === "feedback") delete layer["shader"];
    else delete layers[tab];
  }
}
