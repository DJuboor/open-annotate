/** The text of one box, right below it on the enlarged page. Enter goes on to the next box. */
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { percent } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { IconButton, Swatch, Textarea, TextButton } from "@/ui";
import { toScreen } from "../canvas/draw";
import { useClasses, useEditor, useSession } from "../context";
import { useSmall } from "../Frame";
import type { Label } from "../types";
import { pageOf } from "./layout";
import { textFieldOf, type Viewer } from "./viewer";

const WIDTH = 340;
const CLOSE_UP = 2.6; // screen pixels per point

export function CheckValue({
  viewer,
  label,
  series,
  onOpen,
  onClose,
}: {
  viewer: Viewer;
  label: Label;
  /** All labels to go through. Without it, only this one gets its text. */
  series: readonly Label[] | null;
  onOpen: (label: Label) => void;
  onClose: () => void;
}) {
  const session = useSession();
  const small = useSmall();
  const owner = useClasses().get(label.class_id);
  const readOnly = useEditor((s) => s.readOnly);
  const panel = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ left: 0, top: 0 });
  const { stage } = viewer.board;
  const attribute = textFieldOf(owner, label);
  const value = (attribute && (label.attributes[attribute.id] as string | undefined)) ?? "";
  const said = viewer.textIn(label);
  const at = series?.findIndex((l) => l.id === label.id) ?? 0;

  // biome-ignore lint/correctness/useExhaustiveDependencies: once for every label
  useEffect(() => {
    if (series) {
      viewer.locked = false;
      const page = pageOf(label);
      if (page !== viewer.page) viewer.goTo(page);
      viewer.locked = true;
      session.select([label.id]);
      stage.zoomInto(viewer.boundsOf(label)!, CLOSE_UP);
    }
    const field = panel.current?.querySelector("textarea");
    if (field && !readOnly) {
      field.focus();
      field.select();
    } else panel.current?.focus();
  }, [label.id]);
  useEffect(() => {
    return () => {
      viewer.locked = false;
    };
  }, [viewer]);

  // Stay next to the box, whatever moves.
  useLayoutEffect(() => {
    const follow = () => {
      const { x0, y0, x1, y1 } = viewer.boundsOf(label)!;
      const [left, top] = toScreen(stage.view, [x0, y0]);
      const [right, bottom] = toScreen(stage.view, [x1, y1]);
      const { clientWidth, clientHeight } = stage.host;
      const high = panel.current?.offsetHeight ?? 100;
      const below = bottom + 12 + high < clientHeight || top - high < 20;
      setPlace({
        left: Math.max(8, Math.min((left + right - WIDTH) / 2, clientWidth - WIDTH - 8)),
        top: Math.max(8, Math.min(below ? bottom + 12 : top - high - 12, clientHeight - high - 8)),
      });
    };
    follow();
    return stage.onView(follow);
  }, [viewer, stage, label]);

  // After the last comes the first, and back where it started all are checked.
  const start = useRef(label.id);
  const step = (by: number) => {
    if (by > 0 && !readOnly) session.confirm([label.id]);
    const next = series?.[(at + by + series.length) % series.length];
    if (!next || (by > 0 && next.id === start.current)) onClose();
    else onOpen(next);
  };
  // The card hears its keys itself. These are for when the focus went somewhere else.
  useShortcuts([
    { keys: "enter", run: () => step(1) },
    { keys: "escape", run: onClose },
  ]);
  const write = (text: string) => {
    if (!attribute) return;
    const { [attribute.id]: _, ...rest } = label.attributes;
    session.update(
      label.id,
      { attributes: text ? { ...rest, [attribute.id]: text } : rest },
      `attribute:${label.id}:${attribute.id}`,
    );
  };

  return (
    <div
      ref={panel}
      role="dialog"
      aria-label={`${owner?.name}: ${attribute?.name ?? "text"}`}
      tabIndex={-1}
      // On a phone it is at the top, where the keyboard cannot cover it.
      style={small ? undefined : { ...place, width: WIDTH }}
      className={cn(
        "absolute z-10 rounded-md bg-raised p-3 shadow-pop outline-none",
        small && "inset-x-2 top-2",
      )}
      onKeyDown={(e) => {
        if (e.altKey || e.metaKey || e.ctrlKey) return;
        const typing = e.target instanceof HTMLTextAreaElement;
        if (e.key === "Escape") onClose();
        else if (e.key === "Enter" && !e.shiftKey && !(e.target instanceof HTMLButtonElement))
          step(1);
        else if (e.key === "Tab" && series && (typing || e.target === panel.current))
          step(e.shiftKey ? -1 : 1);
        else return;
        e.preventDefault();
      }}
    >
      <div className="mb-2 flex h-6 items-center gap-2">
        <Swatch color={owner?.color ?? "var(--ink-4)"} />
        <span className="min-w-0 flex-1 truncate font-medium">{owner?.name}</span>
        {series && (
          <>
            <span className="num text-caption text-ink-3">
              {label.confidence !== null && `${percent(label.confidence)} sure, `}
              {at + 1} of {series.length}
            </span>
            <IconButton
              icon={ChevronLeft}
              label="Previous"
              keys="shift+tab"
              size="xs"
              onClick={() => step(-1)}
            />
            <IconButton
              icon={ChevronRight}
              label="Next"
              keys="enter"
              size="xs"
              onClick={() => step(1)}
            />
          </>
        )}
        <IconButton icon={X} label="Close" keys="escape" size="xs" onClick={onClose} />
      </div>
      {attribute && (
        <Textarea
          rows={1}
          aria-label={attribute.name}
          placeholder={readOnly ? "Empty" : `Type what it says`}
          spellCheck={false}
          disabled={readOnly}
          value={value}
          onChange={(e) => write(e.target.value)}
          className="px-2.5 py-1.5 text-reading"
        />
      )}
      {said && said !== value && !readOnly && (
        <p className="mt-2 flex items-baseline gap-2 text-caption text-ink-3">
          <span className="min-w-0 truncate">On the page: {said}</span>
          <TextButton
            className="shrink-0"
            onClick={() => {
              write(said);
              // The button goes away, and the focus would go with it.
              panel.current?.querySelector("textarea")?.focus();
            }}
          >
            Use this
          </TextButton>
        </p>
      )}
    </div>
  );
}
