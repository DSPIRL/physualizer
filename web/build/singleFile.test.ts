import { describe, expect, it } from "vitest";
import { externalReferences, inlineDocument, scriptText } from "./singleFile";

const html = [
  "<!doctype html><html><head>",
  '<script type="module" crossorigin src="./assets/main-a1.js"></script>',
  '<link rel="modulepreload" crossorigin href="./assets/shared-b2.js">',
  '<link rel="stylesheet" crossorigin href="./assets/main-c3.css">',
  "</head><body><canvas></canvas></body></html>",
].join("");

const files = new Map([
  ["assets/main-a1.js", 'const tag = "</script><!-- x";console.log(tag);'],
  ["assets/shared-b2.js", "export const shared = 1;"],
  ["assets/main-c3.css", "body { margin: 0 }"],
]);

describe("inlineDocument", () => {
  it("puts scripts and styles into the page and drops preloads", () => {
    const { html: page, used } = inlineDocument(html, files);
    expect([...used].sort()).toEqual([...files.keys()].sort());
    expect(page).toContain('<script type="module">const tag = "\\x3c/script>\\x3c!-- x";');
    expect(page).toContain("<style>body { margin: 0 }</style>");
    expect(page).not.toContain("modulepreload");
    expect(externalReferences(page)).toEqual([]);
  });

  it("leaves files it does not have", () => {
    const { html: page, used } = inlineDocument(html, new Map());
    expect(used.size).toBe(0);
    expect(externalReferences(page)).toEqual([
      "script ./assets/main-a1.js",
      "link modulepreload ./assets/shared-b2.js",
      "link stylesheet ./assets/main-c3.css",
    ]);
  });
});

describe("externalReferences", () => {
  it("finds style urls and imports that are not data", () => {
    expect(externalReferences('<style>@import "x.css"; a { background: url(./a.png) } b { background: url("data:image/png;base64,AA") }</style>')).toEqual([
      "style @import",
      "style url ./a.png",
    ]);
  });
});

describe("scriptText", () => {
  it("keeps the code equal when read back as a string", () => {
    const code = '"</SCRIPT>"';
    expect(eval(scriptText(code))).toBe(eval(code));
  });
});
