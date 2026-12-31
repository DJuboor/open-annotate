/** Finds words in the whole document and goes from one place to the next. */
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { count } from "@/lib/format";
import { IconButton, Input } from "@/ui";
import { ACTIVE, toScreen, type View } from "../canvas/draw";
import { type Bounds, union } from "../canvas/geometry";
import type { StageSize } from "../canvas/stage";
import type { Viewer } from "./viewer";
import { search, type Word } from "./words";

export interface Found {
  page: number;
  words: Word[];
}

export function Find({
  viewer,
  onFound,
  onClose,
}: {
  viewer: Viewer;
  /** What to mark on the pages, and which of it is the current one. */
  onFound: (found: Found[], current: Found | null) => void;
  onClose: () => void;
}) {
  const { pages } = viewer;
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [read, setRead] = useState(0); // pages of which the words are known
  const [at, setAt] = useState(-1);

  useEffect(() => {
    let current = true;
    void (async () => {
      for (let page = 0; page < pages.count && current; page++) {
        const known = pages.known(page) !== undefined;
        await pages.wordsOf(page);
        if (current && (!known || page === pages.count - 1)) setRead(page + 1);
      }
    })();
    return () => {
      current = false;
    };
  }, [pages]);

  const turns = useStore(viewer.store, (s) => s.turns);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another text finds other things
  const byPage = useMemo(() => new Map<number, Found[]>(), [text, turns]);
  const found = useMemo(() => {
    for (let page = byPage.size; page < read; page++) {
      const places = search(pages.known(page) ?? [], text);
      byPage.set(
        page,
        places.map((words) => ({ page, words })),
      );
    }
    return [...byPage.values()].flat();
  }, [pages, read, text, byPage]);

  const show = useRef(onFound);
  show.current = onFound;
  const current = found[at] ?? null;
  useEffect(() => show.current(found, current), [found, current]);
  useEffect(() => () => show.current([], null), []);

  const go = (index: number) => {
    const to = found[index];
    if (!to) return;
    setAt(index);
    viewer.reveal(to.page, to.words.map((w) => w.box).reduce(union));
  };
  const step = (by: number) => {
    if (!found.length) return;
    // The first step goes to the first place from here on, not to the start of the document.
    const next = found.findIndex((f) => f.page >= viewer.page);
    go(at < 0 ? Math.max(0, next) : (at + by + found.length) % found.length);
  };
  // Show the first place while typing, as soon as there is one.
  const waiting = at < 0 && found.length > 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when a search begins to find
  useEffect(() => {
    if (waiting && found.some((f) => f.page >= viewer.page)) step(1);
  }, [waiting, found]);

  const page = useStore(viewer.store, (s) => s.page);
  const scan = pages.known(page)?.length === 0;
  const done = read === pages.count;
  return (
    <search className="absolute top-3 right-3 z-20 flex animate-fade items-center gap-1 rounded-md bg-raised p-1.5 shadow-pop max-md:inset-x-2 max-md:top-2">
      <Input
        ref={input}
        autoFocus
        size="sm"
        aria-label="Find in this document"
        placeholder="Find in this document"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setAt(-1);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") step(e.shiftKey ? -1 : 1);
          else if (e.key === "Escape") onClose();
          else return;
          e.preventDefault();
        }}
        className="w-52 max-md:w-auto max-md:min-w-0 max-md:flex-1"
      />
      <span
        aria-live="polite"
        className="num min-w-20 whitespace-nowrap px-1 text-caption max-md:min-w-0 text-ink-3"
      >
        {text.trim()
          ? found.length
            ? `${count(Math.max(0, at) + 1)} of ${count(found.length)}${done ? "" : " so far"}`
            : done
              ? "Not found"
              : `Page ${count(read)} of ${count(pages.count)}`
          : scan
            ? "No text here"
            : ""}
      </span>
      <IconButton
        icon={ChevronUp}
        label="Previous place"
        keys="shift+enter"
        disabled={!found.length}
        onClick={() => step(-1)}
      />
      <IconButton
        icon={ChevronDown}
        label="Next place"
        keys="enter"
        disabled={!found.length}
        onClick={() => step(1)}
      />
      <IconButton icon={X} label="Close" keys="escape" onClick={onClose} />
    </search>
  );
}

/** Marks what was found on a page. */
export function paintFound(
  ctx: CanvasRenderingContext2D,
  view: View,
  size: StageSize,
  found: readonly Found[],
  current: Found | null,
  page: number,
): void {
  ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
  for (const place of found) {
    if (place.page !== page) continue;
    ctx.fillStyle = `${ACTIVE}38`;
    ctx.strokeStyle = ACTIVE;
    ctx.lineWidth = 2;
    for (const box of perLine(place.words)) {
      const [x, y] = toScreen(view, [box.x0, box.y0]);
      const area = [x, y, (box.x1 - box.x0) * view.scale, (box.y1 - box.y0) * view.scale] as const;
      ctx.fillRect(...area);
      if (place === current) ctx.strokeRect(...area);
    }
  }
}

function perLine(words: readonly Word[]): Bounds[] {
  const boxes: Bounds[] = [];
  for (const { box } of words) {
    const last = boxes.at(-1);
    if (last && box.y0 < last.y1 && box.y1 > last.y0 && box.x0 >= last.x0)
      boxes[boxes.length - 1] = union(last, box);
    else boxes.push(box);
  }
  return boxes;
}
