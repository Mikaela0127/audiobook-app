// Where the app is, as plain data: three bottom tabs, each with its own back stack. Pure
// functions, so the rules are tested without React.
//
// Shelf:  shelf -> reader, or shelf -> book (details, chapters, downloads) -> reader / cast
// Studio: studio -> production (analysis, voices, rendering) -> cast / voices
// Me:     me -> models (the model that labels who speaks, and its keys)
// Studio's production page leads to models too, and back.
// The player (what plays, line by line) opens over any tab from the mini player, and over the
// reader from its listening bar (there it is not a page here: the reader stays under it).

export type Tab = "shelf" | "studio" | "me";
export type Root = { name: Tab };
export type Page =
  | { name: "book" | "production" | "cast" | "voices" | "reader"; id: string }
  | { name: "models" }
  | { name: "player" };
export type Route = Root | Page;

export type NavState = { tab: Tab; stacks: Record<Tab, Route[]> };

export const TABS: Tab[] = ["shelf", "studio", "me"];

export function initialNav(): NavState {
  return { tab: "shelf", stacks: { shelf: [{ name: "shelf" }], studio: [{ name: "studio" }], me: [{ name: "me" }] } };
}

export function top(s: NavState): Route {
  const stack = s.stacks[s.tab];
  return stack[stack.length - 1];
}

/** The page under the top one (where back leads within the tab), or null at the root. */
export function below(s: NavState): Route | null {
  const stack = s.stacks[s.tab];
  return stack.length > 1 ? stack[stack.length - 2] : null;
}

const withStack = (s: NavState, tab: Tab, stack: Route[]): NavState => ({
  ...s,
  tab,
  stacks: { ...s.stacks, [tab]: stack },
});

const same = (a: Route, b: Route) => a.name === b.name && ("id" in a ? a.id : "") === ("id" in b ? b.id : "");

/** A tab tapped: shows its stack as it was left; tapped again while shown, back to its root. */
export function selectTab(s: NavState, tab: Tab): NavState {
  if (s.tab === tab) return withStack(s, tab, s.stacks[tab].slice(0, 1));
  return { ...s, tab };
}

/** A page opened on top of the tab that is shown (the same page twice is opened once). */
export function push(s: NavState, route: Page): NavState {
  const stack = s.stacks[s.tab];
  if (same(stack[stack.length - 1], route)) return s;
  return withStack(s, s.tab, [...stack, route]);
}

export function pop(s: NavState): NavState {
  const stack = s.stacks[s.tab];
  return stack.length > 1 ? withStack(s, s.tab, stack.slice(0, -1)) : s;
}

/** The player goes when it leads somewhere else: coming back to its tab, the page under it shows. */
function closePlayer(s: NavState): NavState {
  return top(s).name === "player" ? pop(s) : s;
}

/**
 * A book's reader on the shelf, from anywhere (the now-playing bar, the continue card, a
 * book just uploaded): above the book's page when the shelf shows it, else right above the shelf.
 */
export function openReader(from: NavState, id: string): NavState {
  const s = closePlayer(from);
  const stack = s.stacks.shelf;
  const at = stack.findIndex((r) => r.name === "book" && "id" in r && r.id === id);
  const below: Route[] = at >= 0 ? stack.slice(0, at + 1) : [stack[0]];
  const last = stack[stack.length - 1];
  if (last.name === "reader" && "id" in last && last.id === id) return withStack(s, "shelf", stack);
  return withStack(s, "shelf", [...below, { name: "reader", id }]);
}

/** A book's production page in Studio ("Make audiobook" on the shelf). */
export function openStudio(from: NavState, id: string): NavState {
  const s = closePlayer(from);
  const stack = s.stacks.studio;
  const at = stack.findIndex((r) => r.name === "production" && "id" in r && r.id === id);
  return withStack(s, "studio", at >= 0 ? stack.slice(0, at + 1) : [stack[0], { name: "production", id }]);
}

/**
 * Android back, once the screen's own listeners (a sheet, a menu) have passed: pops the
 * tab's stack, then returns to the shelf. null: leave the app.
 */
export function back(s: NavState): NavState | null {
  if (s.stacks[s.tab].length > 1) return pop(s);
  if (s.tab !== "shelf") return { ...s, tab: "shelf" };
  return null;
}

/**
 * A swipe back on iOS, once the screen's own listeners have passed: one page back within
 * the tab. null: a tab's first page, where iOS has nothing to go back to (Android's back
 * goes to the shelf there, then out of the app).
 */
export function swipeBack(s: NavState): NavState | null {
  return below(s) ? pop(s) : null;
}
