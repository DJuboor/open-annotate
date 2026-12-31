import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { Checkbox } from "@/ui";
import { useShortcuts } from "./shortcuts";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const ALSO = { bubbles: true, cancelable: true };

it("hears only its own keys while the focus is in a sheet, and in a dialog what works anywhere", async () => {
  const heard: string[] = [];
  function Page() {
    useShortcuts([
      { keys: "n", run: () => heard.push("page") },
      { keys: "j", inSheet: true, run: () => heard.push("sheet") },
      { keys: "?", anywhere: true, run: () => heard.push("help") },
    ]);
    return (
      <>
        <p>Page</p>
        <div role="dialog" data-sheet="" />
        <div role="alertdialog" />
        <div role="menu" />
      </>
    );
  }
  const container = document.body.appendChild(document.createElement("div"));
  await act(async () => createRoot(container).render(<Page />));
  const press = (where: string) => {
    for (const key of ["n", "j", "?"]) {
      container
        .querySelector(where)!
        .dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    }
    return heard.splice(0);
  };
  expect(press("p")).toEqual(["page", "sheet", "help"]);
  expect(press("[data-sheet]")).toEqual(["sheet", "help"]);
  expect(press("[role=alertdialog]")).toEqual(["help"]);
  expect(press("[role=menu]")).toEqual([]);
});

it("hears Cmd+Enter while a tick box has the focus, and not Enter", async () => {
  const heard: string[] = [];
  function Page() {
    useShortcuts([
      { keys: "enter", run: () => heard.push("enter") },
      { keys: "mod+enter", run: () => heard.push("submit") },
    ]);
    return <Checkbox checked onChange={() => heard.push("tick")} aria-label="Chloe" />;
  }
  const container = document.body.appendChild(document.createElement("div"));
  await act(async () => createRoot(container).render(<Page />));
  const press = (more: KeyboardEventInit) =>
    container
      .querySelector("button")!
      .dispatchEvent(new KeyboardEvent("keydown", { ...more, key: "Enter", ...ALSO }));
  press({});
  press({ ctrlKey: true });
  expect(heard).toEqual(["submit"]);
});

it("hears a sign that a keyboard writes only with AltGr", async () => {
  const heard: string[] = [];
  function Page() {
    useShortcuts([
      { keys: "[", run: () => heard.push("[") },
      { keys: "8", run: () => heard.push("8") },
    ]);
    return null;
  }
  const container = document.body.appendChild(document.createElement("div"));
  await act(async () => createRoot(container).render(<Page />));
  // Given a German keyboard, where [ is on the key of 8. Windows says that AltGr is Ctrl and Alt.
  const press = (init: KeyboardEventInit) =>
    container.dispatchEvent(new KeyboardEvent("keydown", { code: "Digit8", ...init, ...ALSO }));
  press({ key: "[", ctrlKey: true, altKey: true });
  press({ key: "8", ctrlKey: true, altKey: true });
  press({ key: "8" });
  expect(heard).toEqual(["[", "8"]);
});

it("leaves the keys to an input method while it composes a word", async () => {
  // Given a field that takes a name at Enter, and a shortcut
  const heard: string[] = [];
  function Page() {
    useShortcuts([{ keys: "enter", inFields: true, run: () => heard.push("shortcut") }]);
    return <input onKeyDown={(e) => e.key === "Enter" && heard.push("field")} />;
  }
  const container = document.body.appendChild(document.createElement("div"));
  await act(async () => createRoot(container).render(<Page />));
  const press = (more: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { ...more, key: "Enter", ...ALSO });
    container.querySelector("input")!.dispatchEvent(event);
    return heard.splice(0);
  };
  // Then the Enter that ends a word of Japanese does neither, also as Safari reports it
  expect(press({ isComposing: true })).toEqual([]);
  expect(press({ keyCode: 229 })).toEqual([]);
  expect(press({ keyCode: 13 })).toEqual(["field", "shortcut"]);
});
