/** Part of the state of something that is not there from the start, such as the open document. */
import { useSyncExternalStore } from "react";
import type { StoreApi } from "zustand";

export function useStateOf<S, T>(
  owner: { store: StoreApi<S> } | null,
  select: (state: S) => T,
  otherwise: T,
): T {
  return useSyncExternalStore(owner ? owner.store.subscribe : never, () =>
    owner ? select(owner.store.getState()) : otherwise,
  );
}
const never = () => () => {};
