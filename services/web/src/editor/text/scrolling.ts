/** Moves the page while something is dragged to its upper or lower edge. */

const EDGE = 64; // pixels from the edge
const FASTEST = 14; // pixels in every frame

/** The element that scrolls around this one. */
export function scrollerOf(element: HTMLElement): HTMLElement | null {
  let parent = element.parentElement;
  while (parent && !/auto|scroll/.test(getComputedStyle(parent).overflowY))
    parent = parent.parentElement;
  return parent;
}

/**
 * How far to scroll until something can be seen that reaches from top to bottom of a view. What is
 * in sight stays where it is, also under a finger.
 */
export const missing = (top: number, bottom: number, height: number): number =>
  top < 0 ? top : Math.max(0, bottom - height);

/** The same for what somebody is led to: near an edge it comes to the middle, with what is around. */
export const toMiddle = (top: number, bottom: number, height: number): number =>
  top < height / 5 || bottom > (height * 4) / 5 ? (top + bottom - height) / 2 : 0;

export function edgeScroll(element: HTMLElement): { to: (y: number) => void; stop: () => void } {
  const scroller = scrollerOf(element);
  let speed = 0;
  let frame = 0;
  const step = () => {
    scroller?.scrollBy(0, speed);
    frame = speed ? requestAnimationFrame(step) : 0;
  };
  return {
    to(y) {
      const view = scroller?.getBoundingClientRect();
      if (!view) return;
      const above = Math.max(0, view.top + EDGE - y);
      const below = Math.max(0, y - view.bottom + EDGE);
      speed = Math.round((Math.min(EDGE, below || above) / EDGE) * FASTEST) * (below ? 1 : -1);
      if (speed && !frame) frame = requestAnimationFrame(step);
    },
    stop() {
      speed = 0;
      cancelAnimationFrame(frame);
    },
  };
}
