/** Where the links of the selected label lead, when their other end is out of sight. */
import { ArrowDown, ArrowUp } from "lucide-react";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { formOf } from "../canvas/draw";
import { overlaps } from "../canvas/geometry";
import { useClasses, useEditor, useNumbers, useSession } from "../context";
import { thingsIn } from "../same";
import type { Label } from "../types";
import { pageOf } from "./layout";
import type { Viewer } from "./viewer";

const LISTED = 4; // the panel has all of them
const TALL = 34; // pixels of one line

interface Way {
  link: string;
  relation: string;
  other: Label;
  name: string;
  below: boolean;
}

export function Elsewhere({
  viewer,
  drawn,
}: {
  viewer: Viewer;
  /** Called whenever the page was drawn again, so this moves along with it. */
  drawn: RefObject<(() => void) | null>;
}) {
  const session = useSession();
  const labels = useEditor((s) => s.labels);
  const schema = useEditor((s) => s.workspace.label_schema);
  const chosen = useEditor((s) => (s.selected.size === 1 ? [...s.selected][0]! : null));
  const classes = useClasses();
  const numbers = useNumbers();
  const box = useRef<HTMLUListElement>(null);
  const [far, setFar] = useState<readonly string[]>([]);

  const ways = useMemo((): Way[] => {
    const here = chosen && labels.get(chosen);
    if (!here) return [];
    const ids = thingsIn(labels, schema).get(chosen)?.ids ?? [chosen];
    const names = new Map(
      schema.relations?.flatMap((r) =>
        (r.means ?? "link") === "link" ? [[r.id, r.name] as const] : [],
      ),
    );
    return [...labels.values()].flatMap((link) => {
      if (link.kind !== "relation") return [];
      const relation = names.get(link.class_id);
      const { source, target } = link.data;
      const other = labels.get(ids.includes(source) ? target : ids.includes(target) ? source : "");
      if (!relation || !other) return [];
      const below = pageOf(other) !== pageOf(here) ? pageOf(other) > pageOf(here) : null;
      const top = (l: Label) => viewer.boundsOf(l)?.y0 ?? 0;
      const name = `${classes.get(other.class_id)?.name ?? ""} ${numbers.get(other.id) ?? ""}`;
      return { link: link.id, relation, other, name, below: below ?? top(other) > top(here) };
    });
  }, [viewer, labels, schema, chosen, classes, numbers]);

  const place = () => {
    const { board } = viewer;
    const list = box.current;
    const shape = chosen && board.shape(chosen);
    const { clientWidth: width, clientHeight: height } = board.stage.host;
    const window = { x0: 0, y0: 0, x1: width, y1: height };
    const onScreen = (id: string) => {
      const one = board.shape(id);
      if (!one) return null; // on another page
      const { x0, y0, x1, y1 } = formOf(one).bounds;
      const [[left, top], [right, low]] = [board.toScreen([x0, y0]), board.toScreen([x1, y1])];
      const at = { x0: left, y0: top, x1: right, y1: low };
      return overlaps(at, window) ? at : null;
    };
    const at = shape && onScreen(shape.id);
    const next = at ? ways.filter((w) => !onScreen(w.other.id)).map((w) => w.link) : [];
    setFar((now) => (now.join() === next.join() ? now : next));
    if (!list || !at) return;
    const tall = list.offsetHeight || TALL;
    const y = at.y1 + 10 + tall < height ? at.y1 + 10 : Math.max(8, at.y0 - tall - 30);
    const x = Math.max(8, Math.min(at.x0, width - list.offsetWidth - 8));
    list.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: placed again after everything that changes it
  useEffect(() => {
    drawn.current = place;
    place();
    return () => {
      drawn.current = null;
    };
  }, [ways, far]);

  const shown = ways.filter((w) => far.includes(w.link));
  if (!shown.length) return null;
  return (
    <ul
      ref={box}
      className="absolute top-0 left-0 z-20 max-w-[min(20rem,92%)] rounded-md bg-raised p-1 shadow-pop"
    >
      {shown.slice(0, LISTED).map(({ link, relation, other, name, below }) => {
        const Sign = below ? ArrowDown : ArrowUp;
        return (
          <li key={link}>
            <button
              type="button"
              title={`${relation}: ${name}`}
              onClick={() => (session.state.linkMode ? viewer.reach(other) : viewer.open(other))}
              className="flex h-7 w-full items-center gap-1.5 rounded-sm px-2 text-left text-caption transition-colors hover:bg-hover pointer-coarse:h-11"
            >
              <Sign aria-hidden className="size-3 shrink-0 text-ink-3" />
              <span className="shrink-0 text-ink-2">{relation}</span>
              <span className="min-w-0 truncate font-[580]">{name}</span>
              <span className="num shrink-0 text-ink-3">page {pageOf(other) + 1}</span>
            </button>
          </li>
        );
      })}
      {shown.length > LISTED && (
        <li className="px-2 py-1 text-caption text-ink-3">and {shown.length - LISTED} more</li>
      )}
    </ul>
  );
}
