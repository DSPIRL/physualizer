export type FeedMode = "page" | "route" | "ingress";

export function physualizerFeedUrl(
  location: Pick<Location, "protocol" | "host" | "pathname">,
  mode: FeedMode,
): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  if (mode === "route") return `${scheme}//${location.host}/physualizer/ws`;
  const base = location.pathname.endsWith("/") ? location.pathname : location.pathname.replace(/[^/]*$/, "");
  return `${scheme}//${location.host}${base}ws`;
}
