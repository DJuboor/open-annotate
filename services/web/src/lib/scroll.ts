/** What scrolls around an element, from the inside to the outside. */
export function* panesAround(element: Element): Generator<HTMLElement> {
  for (let pane = element.parentElement; pane; pane = pane.parentElement)
    if (/auto|scroll/.test(getComputedStyle(pane).overflowY)) yield pane;
}

/**
 * Brings an element into sight by moving only what has a scroll bar. scrollIntoView also moves
 * frames that cut off what does not fit, and nobody can move those back.
 */
export function bringIntoSight(element: Element, block: "nearest" | "start" = "nearest"): void {
  // The one line of a sheet that is down says what comes next, and stays there. What goes to the
  // start of it is what comes next.
  if (block === "nearest" && element.closest("[data-size=peek]")) return;
  const { scrollMarginTop, scrollMarginBottom } = getComputedStyle(element);
  const above = Number.parseFloat(scrollMarginTop) || 0;
  const below = Number.parseFloat(scrollMarginBottom) || 0;
  for (const pane of panesAround(element)) {
    const [box, view] = [element.getBoundingClientRect(), pane.getBoundingClientRect()];
    const top = box.top - above - view.top;
    const past = box.bottom + below - view.bottom;
    if (block === "start" || top < 0) pane.scrollTop += top;
    else if (past > 0) pane.scrollTop += Math.min(past, top);
  }
}
