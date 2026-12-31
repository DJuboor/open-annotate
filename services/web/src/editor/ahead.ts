/**
 * Files of the next task, loaded while somebody still works on this one. Only the last one of each
 * kind is kept, and it is handed out once, to the editor that opens it.
 */

interface Ready {
  url: string;
  value: unknown;
  drop: () => void;
}
const ready = new Map<string, Ready>();

/** Starts something for an address, unless it was started already. */
export function prepare<T>(
  kind: string,
  url: string,
  start: () => T,
  drop: (value: T) => void,
): void {
  const before = ready.get(kind);
  if (before?.url === url) return;
  before?.drop();
  const value = start();
  ready.set(kind, { url, value, drop: () => drop(value) });
}

/** What was prepared for this address. From now on it belongs to whoever asked. */
export function prepared<T>(kind: string, url: string): T | undefined {
  const found = ready.get(kind);
  if (found?.url !== url) return undefined;
  ready.delete(kind);
  return found.value as T;
}
