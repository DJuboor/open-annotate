/**
 * The signs of the IPA, for whoever has no keyboard with them: first those that the project uses,
 * then all of them by where and how they are made.
 */
import { X } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef } from "react";
import { cn } from "@/lib/cn";
import { IconButton } from "@/ui";
import { useEditor, useSession } from "../context";
import {
  BACKNESS,
  consonants,
  groups,
  PLACES,
  type Sign,
  type SignRow,
  shownSign,
  signsIn,
  signsLike,
  vowels,
} from "./ipa";
import { segmentsOf } from "./segments";
import { useTape, useTapeState } from "./useTape";

const MOST_USED = 40;
/** Fonts of each system that have the signs, and the circles below them. */
const SIGNS = '"Charis SIL", "Doulos SIL", Arial, "Noto Sans", "DejaVu Sans", sans-serif';

export function Signs() {
  const asked = useTapeState((s) => s.signs);
  return asked ? <Panel asked={asked} /> : null;
}

function Panel({ asked }: { asked: number }) {
  const tape = useTape();
  const session = useSession();
  const labels = useEditor((s) => s.labels);
  const panel = useRef<HTMLDivElement>(null);
  /** The text in which somebody writes. */
  const field = useRef<HTMLTextAreaElement | null>(null);
  const close = () => {
    tape.set({ signs: 0 });
    field.current?.focus();
  };

  const { project, label_schema } = session.state.workspace;
  const keeps = `oa-audio-signs-${project.id}`;
  const used = useMemo(() => {
    const before = JSON.parse(localStorage.getItem(keeps) ?? "[]") as string[];
    const texts = segmentsOf(labels)
      .filter((s) => tape.layers.has(s.label.class_id))
      .map((s) => s.text);
    const said = (label_schema.classes ?? []).map((c) => c.description ?? "");
    return signsIn([...texts, ...said], before).slice(0, MOST_USED);
  }, [labels, keeps, label_schema, tape]);
  useEffect(() => {
    localStorage.setItem(keeps, JSON.stringify(used.map((s) => s.text)));
  }, [keeps, used]);

  // Asked for while typing, the keyboard goes to the signs, and back with the one that was chosen.
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked again, it goes there again
  useEffect(() => {
    const active = document.activeElement;
    if (!(active instanceof HTMLTextAreaElement && active.dataset.segment)) return;
    field.current = active;
    panel.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [asked]);
  useEffect(() => {
    const follow = ({ target }: FocusEvent) => {
      if (target instanceof HTMLTextAreaElement && target.dataset.segment) field.current = target;
    };
    document.addEventListener("focusin", follow);
    return () => document.removeEventListener("focusin", follow);
  }, []);

  const write = ({ text }: Sign) => {
    let area = field.current;
    const [segment] = tape.selected;
    if (!area?.isConnected && segment)
      area = document.querySelector(`textarea[data-segment="${segment.id}"]`);
    if (!area || area.readOnly) return;
    area.focus();
    // Typed by the browser, so that its own way to take things back knows it.
    document.execCommand("insertText", false, text);
  };

  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const all = [...panel.current!.querySelectorAll<HTMLButtonElement>("button[data-sign]")];
    const now = document.activeElement as HTMLButtonElement;
    const go = (next: HTMLElement | undefined) =>
      next?.focus({ preventScroll: false }) ?? next?.scrollIntoView({ block: "nearest" });
    const ways = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const way = ways[event.key as keyof typeof ways];
    if (event.key === "Escape") close();
    // Here and not with a click: Enter alone opens the next text.
    else if ((event.key === "Enter" || event.key === " ") && all.includes(now)) now.click();
    else if (way) go(beside(now, all, way[0]!, way[1]!));
    else if (event.key.length === 1 && event.key !== " ") {
      const like = signsLike(event.key);
      const fitting = like.flatMap((text) => all.filter((b) => b.dataset.sign === text).slice(-1));
      go(fitting[(fitting.indexOf(now) + 1) % (fitting.length || 1)]);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const button = (sign: Sign, className?: string) => (
    <button
      key={sign.text}
      type="button"
      data-sign={sign.text}
      title={sign.name}
      aria-label={`${sign.text}, ${sign.name}`}
      // The text keeps the focus.
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => write(sign)}
      // A sign and the circle below it have to be of the same font.
      style={{ fontFamily: SIGNS }}
      className={cn(
        "grid h-5.5 min-w-5.5 place-items-center rounded-sm px-0.5 text-reading leading-none outline-none hover:bg-hover focus-visible:bg-accent-soft focus-visible:text-accent-ink focus-visible:ring-[1.5px] focus-visible:ring-accent pointer-coarse:h-11 pointer-coarse:min-w-11",
        className,
      )}
    >
      {shownSign(sign.text)}
    </button>
  );
  const table = (name: string, columns: string[], rows: SignRow[]) => (
    <table className="shrink-0 border-collapse text-caption" aria-label={name}>
      <thead>
        <tr>
          <th />
          {columns.map((c) => (
            <th
              key={c}
              colSpan={2}
              className="w-11 max-w-11 pb-0.5 text-center align-bottom font-[500] text-[10.5px] text-ink-3 leading-tight tracking-tight"
            >
              {c}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.name} className="border-line border-t">
            <th className="whitespace-nowrap pr-2 text-right font-[500] text-ink-3">{row.name}</th>
            {row.cells.map((sign, i) => (
              <td key={i} className={cn("p-0", i % 2 === 0 && "border-line border-l")}>
                {sign && button(sign, "mx-auto")}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
  return (
    <section
      ref={panel}
      aria-label="Signs of the IPA"
      onKeyDown={keys}
      className="max-h-68 shrink-0 overflow-auto border-line border-t bg-sunken px-3 pb-2 max-md:max-h-52"
    >
      <div className="sticky top-0 left-0 z-10 flex items-center gap-2 bg-sunken py-1.5 max-md:py-0">
        <p className="shrink-0 text-caption text-ink-3">Used here</p>
        <div className="flex min-w-0 flex-1 gap-0.5 max-md:overflow-x-auto max-md:[scrollbar-width:none] md:flex-wrap">
          {used.length ? (
            used.map((s) => button(s))
          ) : (
            <p className="text-caption text-ink-3">
              Nothing yet. What you write in this project will stand here.
            </p>
          )}
        </div>
        <IconButton icon={X} size="xs" label="Close" keys="escape" onClick={close} />
      </div>
      <div className="flex items-start gap-4">
        {table("Consonants", PLACES, consonants)}
        {table("Vowels", BACKNESS, vowels)}
        <div className="min-w-60 flex-1 divide-y divide-line">
          {groups.map((group) => (
            <div
              key={group.name}
              role="group"
              aria-label={group.name}
              className="flex flex-wrap py-0.5"
            >
              {group.signs.map((s) => button(s))}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

/** The closest button in a direction, as the eye finds it. */
function beside(
  from: HTMLElement,
  all: HTMLButtonElement[],
  right: number,
  down: number,
): HTMLButtonElement | undefined {
  const middle = (e: HTMLElement) => {
    const { left, top, width, height } = e.getBoundingClientRect();
    return [left + width / 2, top + height / 2] as const;
  };
  const [x, y] = middle(from);
  let best: HTMLButtonElement | undefined;
  let least = Number.POSITIVE_INFINITY;
  for (const other of all) {
    const [a, b] = middle(other);
    const along = (a - x) * right + (b - y) * down;
    if (other === from || along < 4) continue;
    const far = along + 3 * Math.abs((a - x) * down + (b - y) * right);
    if (far < least) [best, least] = [other, far];
  }
  return best;
}
