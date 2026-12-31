import { useMemo } from "react";
import { type Location, useLocation, useNavigate, useSearchParams } from "react-router";

/** The path of the page that is open. In the demo on the public site it stands after a #. */
export const pathNow = (): string => {
  const { hash, origin, pathname } = window.location;
  return hash.startsWith("#/") ? new URL(hash.slice(1), origin).pathname : pathname;
};

/** What becomes of a name in the address. A function makes it of the values the name has now. */
type Change = string | string[] | null | undefined | ((now: string[]) => string[]);
export type Changes = Record<string, Change>;

/** The address after changes that are not drawn yet, by the one that is, so that they add up. */
const ahead = new WeakMap<Location, URLSearchParams>();

/**
 * State that lives in the address: filters, sorting, the open detail. People can send such a
 * view to each other, and it survives a reload.
 *
 *   const { one, many, set } = useAddress();
 *   const states = many("state");
 *   set({ state: ["todo", "review"], item: null });
 */
export function useAddress() {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const go = useNavigate();
  return useMemo(() => {
    const { state } = location;
    const after = (changes: Changes): URLSearchParams => {
      const next = new URLSearchParams(ahead.get(location) ?? params);
      for (const [name, change] of Object.entries(changes)) {
        const value = typeof change === "function" ? change(next.getAll(name)) : change;
        next.delete(name);
        for (const v of Array.isArray(value) ? value : [value]) if (v) next.append(name, v);
      }
      return next;
    };
    const set = (changes: Changes, { push = false } = {}): void => {
      const before = after({}).toString();
      const next = after(changes);
      ahead.set(location, next);
      setParams(next, { replace: !push, state: push ? { before } : state });
    };
    return {
      one: (name: string): string | null => params.get(name),
      many: (name: string): string[] => params.getAll(name),
      /** Replaces the entry in the history, unless `push` makes the back button return here. */
      set,
      /** For a panel: Back closes it, and going from one thing to the next in it is no step. */
      openPanel: (changes: Changes): void =>
        set(changes, { push: Object.entries(changes).some(([n, v]) => v && !params.has(n)) }),
      /** Closes a panel as Back does. If anything else has changed since it was opened, that stays. */
      closePanel: (changes: Changes): void => {
        if (state?.before === after(changes).toString()) go(-1);
        else set(changes);
      },
    };
  }, [params, setParams, location, go]);
}
