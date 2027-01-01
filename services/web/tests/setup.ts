import "fake-indexeddb/auto";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

afterEach(cleanup);

// jsdom has no layout, and the components only need these to exist.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
Element.prototype.scrollIntoView ??= () => {};
Element.prototype.hasPointerCapture ??= () => false;
// Node 25 has an empty one of its own, which hides the one of jsdom.
if (!localStorage.getItem) {
  const { jsdom } = globalThis as unknown as { jsdom: { window: Window } };
  const value = jsdom.window.localStorage;
  Object.defineProperty(globalThis, "localStorage", { value, configurable: true, writable: true });
}
