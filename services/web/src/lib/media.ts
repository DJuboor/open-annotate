/** Whether a media query matches, kept up to date: useMedia(PHONE) while a table becomes a list. */
import { useCallback, useSyncExternalStore } from "react";

/** The same width at which Tailwind's max-sm ends. */
export const PHONE = "(max-width: 639.98px)";

/** Below it the places of the app are in a dock at the lower edge (Tailwind's max-md). */
export const DOCKED = "(max-width: 767.98px)";

/** Where a panel belongs below a map: a narrow window that is high enough for both. */
export const UPRIGHT = `${DOCKED} and (min-height: 500px)`;

/** Whether the page is being printed. Lists that draw only what is on the screen draw all of it. */
export function usePrinting(): boolean {
  return useSyncExternalStore(
    (changed) => {
      const start = () => {
        isPrinting = true;
        changed();
      };
      const end = () => {
        isPrinting = false;
        changed();
      };
      window.addEventListener("beforeprint", start);
      window.addEventListener("afterprint", end);
      return () => {
        window.removeEventListener("beforeprint", start);
        window.removeEventListener("afterprint", end);
      };
    },
    () => isPrinting,
  );
}
let isPrinting = false;

export function useMedia(query: string): boolean {
  const subscribe = useCallback(
    (changed: () => void) => {
      const media = window.matchMedia(query);
      media.addEventListener("change", changed);
      return () => media.removeEventListener("change", changed);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches);
}
