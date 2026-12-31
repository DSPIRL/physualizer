const SVG_NS = "http://www.w3.org/2000/svg";

export type IconNode =
  | readonly ["path", string]
  | readonly ["circle", number, number, number]
  | readonly ["rect", number, number, number, number, number?]
  | readonly ["line", number, number, number, number]
  | readonly ["polyline", string]
  | readonly ["polygon", string];

export interface IconDefinition {
  readonly nodes: readonly IconNode[];
  readonly filled?: boolean;
}

export const ICONS = {
  previous: { nodes: [["polyline", "15 18 9 12 15 6"]] },
  next: { nodes: [["polyline", "9 18 15 12 9 6"]] },
  play: { nodes: [["polygon", "7 5 19 12 7 19 7 5"]], filled: true },
  pause: {
    nodes: [
      ["rect", 6, 5, 4, 14, 1],
      ["rect", 14, 5, 4, 14, 1],
    ],
    filled: true,
  },
  star: {
    nodes: [
      ["polygon", "12 3 14.9 8.9 21.4 9.8 16.7 14.4 17.8 20.8 12 17.8 6.2 20.8 7.3 14.4 2.6 9.8 9.1 8.9 12 3"],
    ],
  },
  starFilled: {
    nodes: [
      ["polygon", "12 3 14.9 8.9 21.4 9.8 16.7 14.4 17.8 20.8 12 17.8 6.2 20.8 7.3 14.4 2.6 9.8 9.1 8.9 12 3"],
    ],
    filled: true,
  },
  shield: {
    nodes: [["path", "M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z"]],
  },
  clock: {
    nodes: [
      ["circle", 12, 12, 9],
      ["polyline", "12 7 12 12 15.5 14"],
    ],
  },
  pin: {
    nodes: [
      ["path", "M12 17v5"],
      ["path", "M9 3h6l-1 6 3 3v2H7v-2l3-3-1-6z"],
    ],
  },
  sliders: {
    nodes: [
      ["line", 4, 7, 20, 7],
      ["line", 4, 12, 20, 12],
      ["line", 4, 17, 20, 17],
      ["circle", 9, 7, 2],
      ["circle", 15, 12, 2],
      ["circle", 11, 17, 2],
    ],
  },
  code: {
    nodes: [
      ["polyline", "8 7 3 12 8 17"],
      ["polyline", "16 7 21 12 16 17"],
      ["line", 14, 5, 10, 19],
    ],
  },
  fullscreen: {
    nodes: [
      ["polyline", "15 3 21 3 21 9"],
      ["polyline", "9 21 3 21 3 15"],
      ["polyline", "21 15 21 21 15 21"],
      ["polyline", "3 9 3 3 9 3"],
    ],
  },
  exitFullscreen: {
    nodes: [
      ["polyline", "4 14 10 14 10 20"],
      ["polyline", "20 10 14 10 14 4"],
      ["polyline", "14 20 14 14 20 14"],
      ["polyline", "10 4 10 10 4 10"],
    ],
  },
  help: {
    nodes: [
      ["circle", 12, 12, 9],
      ["path", "M9.5 9.5a2.5 2.5 0 0 1 4.8.8c0 1.7-2.3 2.1-2.3 3.4"],
      ["circle", 12, 17.2, 0.6],
    ],
  },
  close: {
    nodes: [
      ["line", 6, 6, 18, 18],
      ["line", 18, 6, 6, 18],
    ],
  },
  search: {
    nodes: [
      ["circle", 11, 11, 7],
      ["line", 16.5, 16.5, 21, 21],
    ],
  },
  check: {
    nodes: [["polyline", "5 12.5 10 17.5 19 7.5"]],
  },
  alert: {
    nodes: [
      ["path", "M12 3L2.5 19.5h19L12 3z"],
      ["line", 12, 9.5, 12, 14],
      ["circle", 12, 16.8, 0.6],
    ],
  },
  info: {
    nodes: [
      ["circle", 12, 12, 9],
      ["line", 12, 11, 12, 16],
      ["circle", 12, 8, 0.6],
    ],
  },
  volume: {
    nodes: [
      ["polygon", "5 9 9 9 14 5 14 19 9 15 5 15 5 9"],
      ["path", "M17.5 8.5a5 5 0 0 1 0 7"],
      ["path", "M20 6a8.5 8.5 0 0 1 0 12"],
    ],
  },
  volumeMuted: {
    nodes: [
      ["polygon", "5 9 9 9 14 5 14 19 9 15 5 15 5 9"],
      ["line", 17.5, 9.5, 21.5, 14.5],
      ["line", 21.5, 9.5, 17.5, 14.5],
    ],
  },
  upload: {
    nodes: [
      ["path", "M12 15V4"],
      ["polyline", "7 9 12 4 17 9"],
      ["path", "M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"],
    ],
  },
  download: {
    nodes: [
      ["path", "M12 4v11"],
      ["polyline", "7 10 12 15 17 10"],
      ["path", "M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"],
    ],
  },
  trash: {
    nodes: [
      ["polyline", "4 7 20 7"],
      ["path", "M9 7V4h6v3"],
      ["path", "M6 7l1 13h10l1-13"],
    ],
  },
  more: {
    nodes: [
      ["circle", 6, 12, 1.4],
      ["circle", 12, 12, 1.4],
      ["circle", 18, 12, 1.4],
    ],
    filled: true,
  },
  grid: {
    nodes: [
      ["rect", 4, 4, 6.5, 6.5, 1.2],
      ["rect", 13.5, 4, 6.5, 6.5, 1.2],
      ["rect", 4, 13.5, 6.5, 6.5, 1.2],
      ["rect", 13.5, 13.5, 6.5, 6.5, 1.2],
    ],
  },
  chevronDown: { nodes: [["polyline", "6 9 12 15 18 9"]] },
  chevronRight: { nodes: [["polyline", "9 6 15 12 9 18"]] },
  eye: {
    nodes: [
      ["path", "M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"],
      ["circle", 12, 12, 2.5],
    ],
  },
  eyeOff: {
    nodes: [
      ["path", "M3 3l18 18"],
      ["path", "M10.6 5.7A9.7 9.7 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16.8 16.8 0 0 1-3.3 4.2"],
      ["path", "M6.2 7.5A16.7 16.7 0 0 0 2.5 12s3.5 6.5 9.5 6.5c1.5 0 2.9-.4 4.1-1"],
    ],
  },
  refresh: {
    nodes: [
      ["path", "M20 12a8 8 0 1 1-2.3-5.7"],
      ["polyline", "20 4 20 9 15 9"],
    ],
  },
  book: {
    nodes: [
      ["path", "M4 5.5A2.5 2.5 0 0 1 6.5 3H20v17H6.5A2.5 2.5 0 0 0 4 22V5.5z"],
      ["path", "M4 19.5A2.5 2.5 0 0 1 6.5 17H20"],
    ],
  },
  sparkles: {
    nodes: [
      ["path", "M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3z"],
      ["path", "M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16z"],
    ],
  },
  speakers: {
    nodes: [
      ["rect", 9, 3, 12, 18, 2],
      ["circle", 15, 14.5, 3],
      ["circle", 15, 7.5, 1],
      ["path", "M6 6H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h1"],
    ],
  },
  music: {
    nodes: [
      ["path", "M9 18V6l11-2v12"],
      ["circle", 6.5, 18, 2.5],
      ["circle", 17.5, 16, 2.5],
    ],
  },
} as const satisfies Record<string, IconDefinition>;

export type IconName = keyof typeof ICONS;

export interface IconOptions {
  readonly size?: number;
  readonly className?: string;
}

function createShape(node: IconNode): SVGElement {
  const el = document.createElementNS(SVG_NS, node[0]);
  switch (node[0]) {
    case "path":
      el.setAttribute("d", node[1]);
      break;
    case "circle":
      el.setAttribute("cx", String(node[1]));
      el.setAttribute("cy", String(node[2]));
      el.setAttribute("r", String(node[3]));
      break;
    case "rect":
      el.setAttribute("x", String(node[1]));
      el.setAttribute("y", String(node[2]));
      el.setAttribute("width", String(node[3]));
      el.setAttribute("height", String(node[4]));
      if (node[5] !== undefined) el.setAttribute("rx", String(node[5]));
      break;
    case "line":
      el.setAttribute("x1", String(node[1]));
      el.setAttribute("y1", String(node[2]));
      el.setAttribute("x2", String(node[3]));
      el.setAttribute("y2", String(node[4]));
      break;
    case "polyline":
    case "polygon":
      el.setAttribute("points", node[1]);
      break;
  }
  return el;
}

export function icon(name: IconName, options: IconOptions = {}): SVGSVGElement {
  const def: IconDefinition = ICONS[name];
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", options.className ? `icon ${options.className}` : "icon");
  if (options.size !== undefined) {
    svg.setAttribute("width", String(options.size));
    svg.setAttribute("height", String(options.size));
    svg.style.width = `${options.size}px`;
    svg.style.height = `${options.size}px`;
  }
  if (def.filled) {
    svg.setAttribute("fill", "currentColor");
    svg.setAttribute("stroke", "none");
  } else {
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.8");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
  }
  for (const node of def.nodes) svg.append(createShape(node));
  return svg;
}
