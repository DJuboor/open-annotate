/**
 * Brings an element into sight by moving only what has a scroll bar. scrollIntoView also moves
 * frames that cut off what does not fit, and nobody can move those back.
 */
export function bringIntoSight(element: Element, block: "nearest" | "start" = "nearest"): void {
  const { scrollMarginTop, scrollMarginBottom } = getComputedStyle(element);
  const above = Number.parseFloat(scrollMarginTop) || 0;
  const below = Number.parseFloat(scrollMarginBottom) || 0;
  for (let pane = element.parentElement; pane; pane = pane.parentElement) {
    if (!/auto|scroll/.test(getComputedStyle(pane).overflowY)) continue;
    const [box, view] = [element.getBoundingClientRect(), pane.getBoundingClientRect()];
    const top = box.top - above - view.top;
    const past = box.bottom + below - view.bottom;
    if (block === "start" || top < 0) pane.scrollTop += top;
    else if (past > 0) pane.scrollTop += Math.min(past, top);
  }
}
