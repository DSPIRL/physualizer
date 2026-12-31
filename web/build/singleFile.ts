import type { Plugin } from "vite";

export const PAGE_FILE = "page.html";

const SCRIPT_TAG = /<script\b([^>]*?)\ssrc=["']([^"']+)["']([^>]*)>\s*<\/script>/gi;
const LINK_TAG = /<link\b[^>]*>/gi;

function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\s${name}=["']([^"']*)["']`, "i").exec(tag);
  return match?.[1] ?? null;
}

function fileName(url: string): string {
  return url.replace(/^\.?\//, "");
}

export function scriptText(code: string): string {
  return code.replace(/<(?=\/script|!--)/gi, "\\x3c");
}

export function styleText(css: string): string {
  return css.replace(/<(?=\/style)/gi, "\\3c ");
}

export interface InlinedDocument {
  readonly html: string;
  readonly used: ReadonlySet<string>;
}

export function inlineDocument(html: string, files: ReadonlyMap<string, string>): InlinedDocument {
  const used = new Set<string>();
  const scripts = html.replace(SCRIPT_TAG, (tag, before: string, src: string, after: string) => {
    const name = fileName(src);
    const code = files.get(name);
    if (code === undefined) return tag;
    used.add(name);
    const type = attribute(`${before} ${after}`, "type");
    return `<script${type ? ` type="${type}"` : ""}>${scriptText(code)}</script>`;
  });
  const links = scripts.replace(LINK_TAG, (tag) => {
    const rel = attribute(tag, "rel")?.toLowerCase();
    const href = attribute(tag, "href");
    if (!href) return tag;
    const name = fileName(href);
    if (rel === "modulepreload" && files.has(name)) {
      used.add(name);
      return "";
    }
    const css = rel === "stylesheet" ? files.get(name) : undefined;
    if (css === undefined) return tag;
    used.add(name);
    return `<style>${styleText(css)}</style>`;
  });
  return { html: links, used };
}

export function externalReferences(html: string): string[] {
  const found: string[] = [];
  for (const match of html.matchAll(/<script\b[^>]*\ssrc=["']?([^"'\s>]+)/gi)) found.push(`script ${match[1]}`);
  for (const match of html.matchAll(LINK_TAG)) {
    const rel = attribute(match[0], "rel")?.toLowerCase() ?? "";
    if (["stylesheet", "modulepreload", "preload", "prefetch", "manifest", "icon"].includes(rel)) {
      found.push(`link ${rel} ${attribute(match[0], "href") ?? ""}`);
    }
  }
  for (const match of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    const css = match[1] ?? "";
    if (/@import\b/i.test(css)) found.push("style @import");
    for (const url of css.matchAll(/url\(\s*["']?([^"')\s]+)/gi)) {
      if (!url[1]?.startsWith("data:")) found.push(`style url ${url[1]}`);
    }
  }
  return found;
}

export function singleFilePage(entry = "index.html"): Plugin {
  return {
    name: "physualizer-single-file-page",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const page = bundle[entry];
      if (!page || page.type !== "asset") {
        this.error(`the single-file page needs ${entry} in the bundle`);
      }
      const files = new Map<string, string>();
      for (const [name, output] of Object.entries(bundle)) {
        if (output.type === "chunk") files.set(name, output.code);
        else if (name.endsWith(".css")) files.set(name, String(output.source));
      }
      const { html, used } = inlineDocument(String(page.source), files);
      const left = Object.keys(bundle).filter((name) => name !== entry && !used.has(name));
      if (left.length) this.error(`the single-file page would still load ${left.join(", ")}`);
      const external = externalReferences(html);
      if (external.length) this.error(`the single-file page still references ${external.join(", ")}`);
      for (const name of [entry, ...used]) delete bundle[name];
      this.emitFile({ type: "asset", fileName: PAGE_FILE, source: html });
    },
  };
}
