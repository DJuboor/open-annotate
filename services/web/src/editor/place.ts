/**
 * Where somebody is in a file, as ?page=3 or ?frame=120 in the address, so that a link leads there.
 * It changes all the time and nothing is drawn from it, so the router is not asked: it would write
 * the address it knows, which can be older than the one that a button has just gone to.
 */
const NAMES = ["page", "frame"] as const;
type Name = (typeof NAMES)[number];

/** The number of the page or frame that the address leads to, 0 without one. */
export const readPlace = (name: Name): number =>
  Number(new URLSearchParams(window.location.search).get(name)) || 0;

/** Writes down where somebody is in the file of a task. */
export function writePlace(taskId: string, name: Name, value: number): void {
  const address = new URL(window.location.href);
  // After submitting, the address is that of the next task while this one is still on the screen.
  if (!address.pathname.endsWith(`/${taskId}`)) return;
  address.searchParams.set(name, String(value));
  window.history.replaceState(window.history.state, "", address);
}

/** The place in the address, to add it to another address of the same task. */
export function samePlace(): string {
  const now = new URLSearchParams(window.location.search);
  return NAMES.flatMap((name) => (now.has(name) ? `&${name}=${now.get(name)}` : [])).join("");
}
