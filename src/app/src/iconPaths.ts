// The icons' shapes on a 24 by 24 grid, drawn as lines unless listed in FILLED. The shapes are
// from Lucide (https://lucide.dev), licence ISC, Copyright (c) Lucide Contributors; parts from
// Feather, licence MIT, Copyright (c) 2013-present Cole Bemis. Data only: src/icon.tsx draws it.

const circle = (x: number, y: number, r: number) => `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
const box = (x: number, y: number, w: number, h: number, r: number) =>
  `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${2 * r - w}a${r} ${r} 0 0 1 ${-r} ${-r}v${2 * r - h}a${r} ${r} 0 0 1 ${r} ${-r}z`;

export const ICONS = {
  // moving about
  back: "m15 18-6-6 6-6",
  forward: "m9 18 6-6-6-6",
  down: "m6 9 6 6 6-6",
  up: "m18 15-6-6-6 6",
  arrowUp: "m5 12 7-7 7 7M12 19V5",
  arrowDown: "M12 5v14M19 12l-7 7-7-7",
  close: "M18 6 6 18M6 6l12 12",
  less: "M5 12h14",
  more: `${circle(5, 12, 2)}${circle(12, 12, 2)}${circle(19, 12, 2)}`,
  // the tabs
  shelf: "m16 6 4 14M12 6v14M8 8v12M4 4v16",
  studio: "M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3zM19 10v2a7 7 0 0 1-14 0v-2M12 19v3",
  me: `${circle(12, 8, 5)}M20 21a8 8 0 0 0-16 0`,
  // the shelf and a book
  search: `${circle(11, 11, 8)}M21 21l-4.34-4.34`,
  add: "M5 12h14M12 5v14",
  sort: "M3 6h18M7 12h10M10 18h4",
  read: "M12 7v14M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z",
  listen: "M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3",
  download: "M12 17V3M6 11l6 6 6-6M19 21H5",
  check: "M20 6 9 17l-5-5",
  cloud: "M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9z",
  offline: "m2 2 20 20M5.782 5.782A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.307-.193M21.532 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7.008 7.008 0 0 0 10 5.07",
  pin: "M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z",
  folder: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z",
  picture: `${box(3, 3, 18, 18, 2)}${circle(9, 9, 2)}M21 15l-3.086-3.086a2 2 0 0 0-2.828 0L6 21`,
  edit: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497zM15 5l4 4",
  trash: "M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2M10 11v6M14 11v6",
  refresh: "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8M21 3v5h-5M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16M8 16H3v5",
  list: "M3 12h.01M3 18h.01M3 6h.01M8 12h13M8 18h13M8 6h13",
  covers: `${box(3, 3, 7, 7, 1)}${box(14, 3, 7, 7, 1)}${box(14, 14, 7, 7, 1)}${box(3, 14, 7, 7, 1)}`,
  cast: `M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2${circle(9, 7, 4)}M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75`,
  off: circle(12, 12, 9),
  on: `${circle(12, 12, 9)}M8.5 12.2l2.4 2.4 4.8-4.9`,
  info: `${circle(12, 12, 10)}M12 16v-4M12 8h.01`,
  // the player and the reader
  play: "M8 4.9v14.2a.8.8 0 0 0 1.22.68l11.4-7.1a.8.8 0 0 0 0-1.36L9.22 4.22A.8.8 0 0 0 8 4.9z",
  pause: `${box(6, 4, 4, 16, 1)}${box(14, 4, 4, 16, 1)}`,
  stop: box(6, 6, 12, 12, 2),
  previous: "M19 20 9 12l10-8v16zM5 19V5",
  next: "M5 4l10 8-10 8V4zM19 5v14",
  jumpBack: "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5",
  jumpOn: "M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8M21 3v5h-5",
  timer: "M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9z",
  flag: "M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1zM4 22v-7",
  text: "M21 14h-5M16 16v-3.5a2.5 2.5 0 0 1 5 0V16M4.5 13h6M3 16l4.5-9 4.5 9",
  bookmark: "m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z",
  bookmarked: "m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z",
  scan: "M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2M7 12h10",
  copy: `${box(8, 8, 14, 14, 2)}M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2`,
} as const;

export type IconName = keyof typeof ICONS;

/** Drawn as areas: what plays, and the dots of "more". */
export const FILLED: ReadonlySet<IconName> = new Set(["play", "pause", "stop", "more"]);
/** Areas with a line around them, as the marks of "previous" and "next" are, and a bookmark that is set. */
export const SOLID: ReadonlySet<IconName> = new Set(["previous", "next", "bookmarked"]);
