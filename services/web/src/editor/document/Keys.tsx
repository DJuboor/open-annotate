/** Going from page to page, with the keyboard and in the top bar. */
import { ChevronDown, ChevronUp } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { count } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { IconButton, Input } from "@/ui";
import { Divider } from "../Frame";
import type { Viewer } from "./viewer";

export function Keys({
  viewer,
  step,
  check,
  order,
  text,
  find,
}: {
  viewer: Viewer;
  /** Selects the next or the previous label, also on other pages. */
  step: (by: 1 | -1) => void;
  check: (() => void) | null;
  order: (() => void) | null;
  /** Shows the text of the document, or hides it. */
  text: (() => void) | null;
  find: () => void;
}) {
  const { board, pages } = viewer;
  const to = (keys: string, label: string, page: () => number) => ({
    keys,
    label,
    group: "Pages",
    repeat: true,
    run: () => viewer.goTo(page()),
  });
  useShortcuts([
    ...(pages.count > 1
      ? [
          to("pagedown", "Next page", () => viewer.page + 1),
          to("pageup", "Previous page", () => viewer.page - 1),
          to("home", "First page", () => 0),
          to("end", "Last page", () => pages.count - 1),
        ]
      : []),
    { keys: "w", label: "Fit the width", group: "View", run: () => viewer.fitWidth() },
    { keys: "shift+t", label: "Turn this page", group: "View", run: () => viewer.turn() },
    { keys: "mod+f", label: "Find words", group: "Pages", inFields: true, run: find },
    {
      keys: "tab",
      label: "Next label, also on other pages",
      group: "View",
      repeat: true,
      run: () => {
        if (!board.skip()) step(1);
      },
    },
    {
      keys: "shift+tab",
      label: "Previous label, also on other pages",
      group: "View",
      repeat: true,
      run: () => step(-1),
    },
    ...(check
      ? [
          {
            keys: "enter",
            label: "Check the texts one by one",
            group: "Editing",
            run: () => {
              if (board.tool.busy || board.state.tool === "brush") board.enter();
              else check();
            },
          },
        ]
      : []),
    ...(order ? [{ keys: "n", label: "Reading order", group: "Tools", run: order }] : []),
    ...(text ? [{ keys: "shift+d", label: "Text of the document", group: "View", run: text }] : []),
  ]);
  return null;
}

/** Which page this is. Type another number to go there. */
export function PageField({ viewer }: { viewer: Viewer }) {
  const page = useStore(viewer.store, (s) => s.page);
  const total = viewer.pages.count;
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(String(page + 1));
  useEffect(() => setText(String(page + 1)), [page]);
  useShortcuts([
    { keys: "g", label: "Go to a page", group: "Pages", run: () => input.current?.select() },
  ]);
  const go = () => {
    const wanted = Number.parseInt(text, 10);
    if (wanted >= 1) viewer.goTo(wanted - 1);
    setText(String(viewer.page + 1));
  };
  return (
    <>
      <IconButton
        icon={ChevronUp}
        label="Previous page"
        keys="pageup"
        disabled={page === 0}
        onClick={() => viewer.goTo(page - 1)}
      />
      <IconButton
        icon={ChevronDown}
        label="Next page"
        keys="pagedown"
        disabled={page === total - 1}
        onClick={() => viewer.goTo(page + 1)}
      />
      <Input
        ref={input}
        size="sm"
        aria-label="Page"
        inputMode="numeric"
        value={text}
        onFocus={(e) => e.target.select()}
        onChange={(e) => setText(e.target.value)}
        onBlur={go}
        onKeyDown={(e) => {
          if (e.key === "Escape") setText(String(page + 1));
          if (e.key === "Enter" || e.key === "Escape") {
            // After the state above is on screen, so leaving does not go anywhere else.
            setTimeout(() => viewer.board.stage.host.focus({ preventScroll: true }));
          }
        }}
        className="num h-7 w-11 px-1 text-center"
      />
      <span className="num whitespace-nowrap text-caption text-ink-3">of {count(total)}</span>
      <Divider vertical />
    </>
  );
}
