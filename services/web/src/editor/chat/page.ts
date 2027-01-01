/** A page that is longer than the screen: where it opens, and which of its parts somebody reads. */
import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { useChat } from "./context";

const GAP = 12; // pixels above the place at which a page opens
const GOING = 700; // ms in which a page still moves by itself after an answer or a key
const SEEN = 48; // pixels of a part that have to be on the screen

/**
 * Opens a page at one place and not at its top. What stands above that place is drawn bit by bit
 * and grows, so the page holds on to the place until somebody does something.
 */
export function useOpensAt(page: RefObject<HTMLElement | null>, place: string | null): void {
  useLayoutEffect(() => {
    const pane = page.current;
    const goal = place && pane?.querySelector(place);
    if (!pane || !goal) return;
    const hold = () => {
      const past = goal.getBoundingClientRect().top - pane.getBoundingClientRect().top;
      pane.scrollTop += past - GAP;
    };
    const watch = new ResizeObserver(hold);
    for (const child of pane.children) watch.observe(child);
    const acts = new AbortController();
    const end = () => {
      watch.disconnect();
      acts.abort();
    };
    for (const act of ["wheel", "touchmove", "pointerdown", "keydown"])
      window.addEventListener(act, end, { passive: true, signal: acts.signal });
    return end;
  }, [page, place]);
}

/**
 * Goes along with somebody who scrolls. Once nothing of the part they were at is on the screen,
 * the first one there is what they read, and what is asked about it shows.
 */
export function useLook(page: RefObject<HTMLElement | null>, kind: "message" | "document"): void {
  const { flow } = useChat();
  useEffect(() => {
    const pane = page.current;
    if (!pane) return;
    let goingUntil = 0;
    let frame = 0;
    const unsubscribe = flow.store.subscribe((now, before) => {
      if (now.move !== before.move) goingUntil = performance.now() + GOING;
    });
    const look = () => {
      frame = 0;
      if (performance.now() < goingUntil) return;
      const view = pane.getBoundingClientRect();
      const isSeen = (part: Element | null): boolean => {
        const box = part?.getBoundingClientRect();
        if (!box) return false;
        const seen = Math.min(box.bottom, view.bottom) - Math.max(box.top, view.top);
        return seen >= Math.min(SEEN, box.height);
      };
      const at = flow.store.getState()[kind];
      if (isSeen(pane.querySelector(`[data-part="${CSS.escape(at)}"]`))) return;
      const next = [...pane.querySelectorAll<HTMLElement>("[data-asked]")].find(isSeen);
      if (next) flow.look(next.dataset.part!);
    };
    const scrolled = () => {
      frame ||= requestAnimationFrame(look);
    };
    pane.addEventListener("scroll", scrolled, { passive: true });
    return () => {
      unsubscribe();
      cancelAnimationFrame(frame);
      pane.removeEventListener("scroll", scrolled);
    };
  }, [page, kind, flow]);
}

/**
 * Keeps the end of a short text on the screen while a longer one next to it is read, so that what
 * they come to can be compared.
 */
export function useStaysInView({ above, below = 0 }: { above: number; below?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const body = ref.current!;
    const pane = body.closest<HTMLElement>("[data-scroll]")!;
    const place = () => {
      body.style.top = `${Math.min(above, pane.clientHeight - below - body.offsetHeight)}px`;
    };
    const watch = new ResizeObserver(place);
    watch.observe(body);
    watch.observe(pane);
    return () => watch.disconnect();
  }, [above, below]);
  return ref;
}
