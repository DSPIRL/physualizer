import { afterEach, describe, expect, it } from "vitest";
import { createTranslator } from "../i18n";
import { askForToken } from "./token";

const t = createTranslator({ url: "en", storage: null, languages: [] });

const escape = (target: EventTarget) => target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

const overlay = () => {
  const root = document.createElement("div");
  document.body.append(root);
  return root;
};

afterEach(() => document.body.replaceChildren());

describe("token form", () => {
  it("explains where the token comes from and reveals it on request", () => {
    const root = overlay();
    void askForToken(root, null, t);
    const form = root.querySelector("form");
    expect(form?.textContent).toContain(t.t("token.intro"));
    expect(form?.textContent).toContain(t.t("token.hint"));
    const input = form?.querySelector<HTMLInputElement>("input:not([type=checkbox])");
    const reveal = form?.querySelector<HTMLButtonElement>(".token-reveal");
    expect(input?.type).toBe("password");
    reveal?.click();
    expect(input?.type).toBe("text");
    expect(reveal?.getAttribute("aria-pressed")).toBe("true");
    expect(reveal?.getAttribute("aria-label")).toBe(t.t("token.hide"));
  });

  it("resolves null on Escape only when dismissible", async () => {
    const root = overlay();
    let settled = false;
    void askForToken(root, null, t).then(() => (settled = true));
    escape(root.querySelector("form") as HTMLFormElement);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(root.querySelector("form")).not.toBeNull();
    root.replaceChildren();
    const result = askForToken(root, null, t, t.t("token.refused"), true);
    expect(root.querySelector(".token-error")?.textContent).toBe(t.t("token.refused"));
    escape(root.querySelector("form") as HTMLFormElement);
    await expect(result).resolves.toBeNull();
    expect(root.querySelector("form")).toBeNull();
  });
});
