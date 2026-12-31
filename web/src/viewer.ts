export type ViewerMode = "page" | "route" | "ingress";

const INGRESS_PATH = /\/api\/hassio_ingress\/[^/]+\//;
export const FRAME_ORIGIN = "https://page.invalid";

export function withIngress(context: ViewerContext, enabled: boolean): ViewerContext {
  return context.mode === "ingress" && !enabled ? { ...context, mode: "route" } : context;
}

export interface ViewerContext {
  readonly mode: ViewerMode;
  readonly framed: boolean;
  readonly player: string | null;
  readonly flagParam: string | null;
  readonly milkdropUrl: string;
  readonly preset: string | null;
  readonly switching: { mode?: string; intervalSec?: number };
  readonly kiosk: boolean;
  readonly embed: boolean;
  readonly safe: boolean | null;
  readonly hud: boolean | null;
  readonly lang: string | null;
}

const TRUE = new Set(["1", "true", "yes", "on", ""]);
const FALSE = new Set(["0", "false", "no", "off"]);
const LANG = /^[A-Za-z]{2,3}([_-][A-Za-z0-9]{2,8})?$/;

export function booleanParam(params: URLSearchParams, name: string): boolean | null {
  const value = params.get(name);
  if (value === null) return null;
  const normalized = value.trim().toLowerCase();
  if (TRUE.has(normalized)) return true;
  if (FALSE.has(normalized)) return false;
  return null;
}

function switching(params: URLSearchParams): { mode?: string; intervalSec?: number } {
  const mode = params.get("switch");
  const interval = Number(params.get("interval"));
  return { ...(mode ? { mode } : {}), ...(Number.isFinite(interval) && interval > 0 ? { intervalSec: interval } : {}) };
}

function frameBase(baseUri: string | undefined): URL | null {
  if (!baseUri) return null;
  try {
    const url = new URL(baseUri);
    return url.origin === FRAME_ORIGIN ? url : null;
  } catch {
    return null;
  }
}

export function viewerContext(
  location: Pick<Location, "protocol" | "host" | "pathname" | "search">,
  baseUri: string | undefined = globalThis.document?.baseURI,
): ViewerContext {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  const frame = frameBase(baseUri);
  const params = new URLSearchParams(frame ? frame.search : location.search);
  const player = params.get("player");
  const query = player ? `?player=${encodeURIComponent(player)}` : "";
  return {
    mode: frame || /\/provider_page\/[^/]+\//.test(location.pathname) ? "page" : INGRESS_PATH.test(location.pathname) ? "ingress" : "route",
    framed: frame !== null,
    player,
    flagParam: params.get("flags"),
    milkdropUrl: `${scheme}//${location.host}/milkdrop_visualizer${query}`,
    preset: params.get("preset"),
    switching: switching(params),
    kiosk: booleanParam(params, "kiosk") === true,
    embed: booleanParam(params, "embed") === true,
    safe: booleanParam(params, "safe"),
    hud: booleanParam(params, "hud"),
    lang: LANG.test(params.get("lang") ?? "") ? params.get("lang") : null,
  };
}
