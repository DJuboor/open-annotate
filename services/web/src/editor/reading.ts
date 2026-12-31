/** Reading a text or a chat that is longer than the window, without a mouse. */
import { useShortcuts } from "@/lib/shortcuts";
import { scrollerOf } from "./text/scrolling";

export const onButton = (event: KeyboardEvent): boolean =>
  !!(event.target as HTMLElement).closest("button, a, [role=button]");

const LEAST = 20; // pixels that have to be left of something in sight

/** Whether something can be seen, or was scrolled away. */
export function isInSight(element: Element): boolean {
  const box = element.getBoundingClientRect();
  let { top, bottom } = box;
  for (let at = element as HTMLElement | null; at; ) {
    at = scrollerOf(at);
    const view = at?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight };
    top = Math.max(top, view.top);
    bottom = Math.min(bottom, view.bottom);
  }
  return bottom - top >= Math.min(box.height, LEAST);
}

/** Space scrolls by most of what is in sight. Safari does so by itself only where the focus is. */
export function useReadingKeys(paneNow: (by: 1 | -1) => Element | null | undefined): void {
  const scroll = (by: 1 | -1) => {
    const pane = paneNow(by);
    pane?.scrollBy({ top: by * pane.clientHeight * 0.85, behavior: "smooth" });
  };
  const shared = { group: "Reading", repeat: true, when: (e: KeyboardEvent) => !onButton(e) };
  useShortcuts([
    { keys: "space", label: "Scroll down", ...shared, run: () => scroll(1) },
    { keys: "shift+space", label: "Scroll up", ...shared, run: () => scroll(-1) },
  ]);
}
