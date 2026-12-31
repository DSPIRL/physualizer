import { describe, expect, it } from "vitest";
import { viewerContext, withIngress } from "./viewer";

describe("viewerContext", () => {
  it("recognises a provider page session", () => {
    const context = viewerContext({
      protocol: "http:",
      host: "localhost:8095",
      pathname: "/provider_page/abc123/",
      search: "",
    });
    expect(context.mode).toBe("page");
  });

  it("recognises the provider page framed by the Music Assistant app and reads its query from the base", () => {
    const context = viewerContext(
      { protocol: "about:", host: "", pathname: "srcdoc", search: "" },
      "https://page.invalid/?player=kitchen&kiosk=1",
    );
    expect(context.mode).toBe("page");
    expect(context.framed).toBe(true);
    expect(context.player).toBe("kitchen");
    expect(context.kiosk).toBe(true);
  });

  it("is not framed for another base", () => {
    const context = viewerContext({ protocol: "http:", host: "ma", pathname: "/provider_page/abc/", search: "" }, "http://ma/provider_page/abc/");
    expect(context.framed).toBe(false);
  });

  it("recognises Home Assistant Ingress and falls back to the route when the flag is off", () => {
    const context = viewerContext({
      protocol: "https:",
      host: "ha.example",
      pathname: "/api/hassio_ingress/AbC-123/physualizer/",
      search: "",
    });
    expect(context.mode).toBe("ingress");
    expect(withIngress(context, true).mode).toBe("ingress");
    expect(withIngress(context, false).mode).toBe("route");
  });

  it("builds the relay URL with the player and reads flags on the own route", () => {
    const context = viewerContext({
      protocol: "https:",
      host: "ma.example",
      pathname: "/physualizer/",
      search: "?player=living%20room&flags=debug_hud",
    });
    expect(context).toEqual({
      mode: "route",
      framed: false,
      player: "living room",
      flagParam: "debug_hud",
      milkdropUrl: "wss://ma.example/milkdrop_visualizer?player=living%20room",
      preset: null,
      switching: {},
      kiosk: false,
      embed: false,
      safe: null,
      hud: null,
      lang: null,
    });
  });

  it("reads the preset and switching parameters", () => {
    const context = viewerContext({
      protocol: "http:",
      host: "localhost",
      pathname: "/physualizer/",
      search: "?preset=bundled:orbit&switch=timer&interval=20",
    });
    expect(context.preset).toBe("bundled:orbit");
    expect(context.switching).toEqual({ mode: "timer", intervalSec: 20 });
  });

  const at = (search: string) =>
    viewerContext({ protocol: "http:", host: "localhost", pathname: "/physualizer/", search });

  it("reads kiosk and embed switches", () => {
    expect(at("?kiosk=1&embed=true")).toMatchObject({ kiosk: true, embed: true });
    expect(at("?kiosk")).toMatchObject({ kiosk: true, embed: false });
    expect(at("?kiosk=0&embed=maybe")).toMatchObject({ kiosk: false, embed: false });
  });

  it("keeps Safe Mode and the HUD unset unless asked", () => {
    expect(at("")).toMatchObject({ safe: null, hud: null });
    expect(at("?safe=off&hud=no")).toMatchObject({ safe: false, hud: false });
    expect(at("?safe=1&hud=1")).toMatchObject({ safe: true, hud: true });
    expect(at("?safe=sometimes").safe).toBeNull();
  });

  it("accepts only language tags as the language", () => {
    expect(at("?lang=de-AT").lang).toBe("de-AT");
    expect(at("?lang=pt_BR").lang).toBe("pt_BR");
    expect(at("?lang=../../etc").lang).toBeNull();
    expect(at("?lang=").lang).toBeNull();
  });
});
