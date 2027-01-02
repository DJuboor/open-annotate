/**
 * Going through the labels one after the other to say more about each: whether it is hidden in
 * part, a group, a drawing. Every choice has a digit then, and Tab goes on. Where a text is asked,
 * the caret is always in it, and the digits are held with Ctrl on a Mac and Alt elsewhere. Digits
 * mean classes again as soon as somebody leaves.
 */

import { ChevronLeft, ChevronRight, ListChecks, X } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef } from "react";
import { cn } from "@/lib/cn";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton, Swatch, Tooltip, toast } from "@/ui";
import { useClasses, useEditor, useNumbers, useSession } from "../context";
import { useSmall } from "../Frame";
import { Attributes, fieldOf, hasWords, useAttributeKeys, useChosen } from "../panels/Attributes";
import { shownAttributes } from "../required";
import { isSuggestion, type Label } from "../types";
import { Bar, Right } from "../WorkBar";
import type { Board, ToolName } from "./board";
import { toggleCrowd } from "./ShapeActions";

const ROW = 44; // pixels that the bar has below the picture
const SWIPE = 48; // pixels sideways after which a finger wants the next label

/**
 * The labels there is something to say about: one class after the other, or in the order that an
 * editor gives, where not all of them are on the board at once.
 */
function useOrder(board: Board | null, given?: readonly Label[]): string[] {
  const classes = useClasses();
  const numbers = useNumbers();
  const labels = useEditor((s) => s.labels);
  const hidden = useEditor((s) => s.hidden);
  return useMemo(() => {
    const places = new Map([...classes.keys()].map((id, i) => [id, i]));
    const place = (id: string) => places.get(labels.get(id)?.class_id ?? "") ?? 0;
    const found = (given?.map((l) => l.id) ?? [...numbers.keys()]).filter((id) => {
      const label = labels.get(id);
      const owner = classes.get(label?.class_id ?? "");
      const isSeen = !hidden.has(id) && !hidden.has(owner?.id ?? "");
      return !!owner?.attributes?.length && isSeen && (!!given || board?.shape(id));
    });
    return given ? found : found.sort((a, b) => place(a) - place(b));
  }, [board, given, classes, numbers, labels, hidden]);
}

/**
 * Starts it, and the keys for what is selected while nobody goes through the labels. Returned is
 * how to begin, or null where nothing is asked about a label.
 */
export function useOneByOne(
  board: Board | null,
  order?: readonly Label[],
): { some: boolean; toggle: () => void } | null {
  const session = useSession();
  const classes = useClasses();
  const readOnly = useEditor((s) => s.readOnly);
  const active = useEditor((s) => s.oneByOne);
  const chosen = useChosen();
  const isUseful = !readOnly && [...classes.values()].some((c) => c.attributes?.length);
  const some = useOrder(board, order).length > 0;
  const isEmpty = useNumbers().size === 0;
  const toggle = () => {
    if (active || some) session.store.setState({ oneByOne: !active });
    else if (isEmpty) toast("Label something first. Then you can say more about each label here");
    else toast("Nothing more is asked about these labels");
  };
  useShortcuts(
    [
      {
        keys: "a",
        label: "Go through the labels one by one",
        group: "Selected label",
        run: toggle,
      },
      {
        keys: "g",
        label: "A crowd, not one object",
        group: "Selected label",
        run: () => void toggleCrowd(session),
      },
    ],
    isUseful,
  );
  const [one, more] = chosen;
  const asked = classes.get(one?.class_id ?? "")?.attributes;
  useAttributeKeys(chosen, {
    held: hasWords(asked) ? "hold" : "alt",
    enabled: !active,
    fields: { current: document },
  });
  // What has to be written about a label, such as a line of a receipt, is typed right after drawing
  // it. A finger would bring up a keyboard that covers the picture.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for every label
  useEffect(() => {
    if (!one || more || !board?.isDone(one.id)) return;
    const needed = shownAttributes(asked, one).find((a) => a.type === "text" && a.required);
    if (needed && !one.attributes[needed.id])
      fieldOf(document, needed.id)?.focus({ preventScroll: true });
  }, [one?.id]);
  return isUseful ? { some, toggle } : null;
}

/** Starts it, while nothing is selected and something was labeled. */
export function GoThrough({ steps }: { steps: ReturnType<typeof useOneByOne> }) {
  if (!steps?.some) return null;
  return (
    <Tooltip content="One label after the other, to say more about each" keys="a">
      <Button variant="ghost" size="sm" icon={ListChecks} onClick={steps.toggle}>
        Go through the labels
      </Button>
    </Tooltip>
  );
}

/** One label, and everything that can be said about it. Mounted only while somebody does this. */
export function OneByOne({
  board,
  order: given,
  onShow = (id, covered) => board.study(id, covered),
  above,
}: {
  board: Board;
  /** In which order, also through labels that are not on the board yet. See useOneByOne. */
  order?: readonly Label[];
  /** Brings a label into view, above what covers some pixels of the lower edge. */
  onShow?: (id: string, covered: number) => void;
  /** What only this editor says about a label. */
  above?: (label: Label) => ReactNode;
}) {
  const session = useSession();
  const classes = useClasses();
  const numbers = useNumbers();
  const small = useSmall();
  const labels = useEditor((s) => s.labels);
  const selected = useEditor((s) => s.selected);
  const chosen = useChosen();
  const order = useOrder(board, given);
  const card = useRef<HTMLDivElement>(null);
  const start = useRef<string | null>(null);
  const last = useRef<{ id: string; at: number } | null>(null);
  const swipe = useRef<number | null>(null);

  const leave = () => session.store.setState({ oneByOne: false });
  // The bar grows over the picture by what has no room in the row below it.
  const show = (id: string) =>
    onShow(id, small ? 0 : Math.max(0, (card.current?.offsetHeight ?? 0) - ROW));
  const current = [...selected].at(-1);
  const at = current ? order.indexOf(current) : -1;
  const from = Math.max(0, start.current ? order.indexOf(start.current) : 0);
  const count = order.length;
  const passed = (at - from + count) % count;

  const go = (by: 1 | -1) => {
    if (by > 0 && passed === count - 1) {
      leave();
      toast(count === 1 ? "That was the only label" : `That was the last of ${count} labels`);
    } else if (by > 0 || passed > 0) show(order[(at + by + count) % count]!);
  };

  const right = () => {
    session.confirm(selected);
    go(1);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: where it starts is decided once
  useEffect(() => {
    const before: ToolName = board.state.tool;
    board.pickTool("select");
    board.stage.setDim(true);
    start.current = order[Math.max(0, at)] ?? null;
    if (start.current) show(start.current);
    const stop = board.store.subscribe(({ tool }) => {
      if (tool !== "select" && tool !== "pan") leave(); // somebody goes on drawing
    });
    return () => {
      stop();
      board.stage.setDim(false);
      if (board.state.tool === "select") board.pickTool(before);
    };
  }, [board]);

  // Deleting a label goes on with the one after it. Selecting nothing leaves.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only what is selected matters
  useEffect(() => {
    if (at >= 0) last.current = { id: current!, at };
    else if (!selected.size && last.current) {
      const next = order[Math.min(last.current.at, order.length - 1)];
      const isGone = !labels.has(last.current.id);
      if (start.current === last.current.id) start.current = next ?? null;
      if (isGone && next) show(next);
      else leave();
    }
  }, [selected]);

  useShortcuts([
    { keys: "tab", label: "Next label", group: "One by one", inFields: true, run: () => go(1) },
    {
      keys: "enter",
      label: "It is right the way it is, next label",
      group: "One by one",
      run: () => right(),
    },
    {
      keys: "shift+tab",
      label: "Previous label",
      group: "One by one",
      inFields: true,
      run: () => go(-1),
    },
    { keys: "escape", label: "Stop", group: "One by one", inFields: true, run: leave },
  ]);
  const [first] = chosen;
  const owner = first && classes.get(first.class_id);
  useAttributeKeys(chosen, {
    held: hasWords(owner?.attributes) ? "hold" : undefined,
    fields: card,
  });

  // What is typed goes into the label on the screen, also after a button was pressed. A phone would
  // cover the picture with its keyboard, so there people tap the field.
  const isHere = useRef<string | undefined>(undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: also when the label or a value changes
  useEffect(() => {
    if (small || !card.current) return;
    const isNew = isHere.current !== first?.id;
    isHere.current = first?.id;
    const texts = [...card.current.querySelectorAll("textarea")];
    if (!isNew && texts.some((t) => t === document.activeElement)) return;
    const text = texts.find((t) => !t.value) ?? texts[0];
    text?.focus({ preventScroll: true });
    text?.setSelectionRange(text.value.length, text.value.length);
  }, [first?.id, first?.attributes, small]);
  if (!first || !owner) return null;
  const same = chosen.every((l) => l.class_id === first.class_id);
  const name =
    chosen.length > 1 ? `${chosen.length} labels` : `${owner.name} ${numbers.get(first.id) ?? ""}`;
  const steps = (
    <>
      <IconButton
        icon={X}
        label="Stop going through the labels"
        keys="escape"
        size={small ? "md" : "sm"}
        onClick={leave}
      />
      <IconButton
        icon={ChevronLeft}
        label="Previous label"
        keys="shift+tab"
        size={small ? "md" : "sm"}
        disabled={passed === 0}
        className={cn(small && passed === 0 && "hidden")}
        onClick={() => go(-1)}
      />
      <IconButton
        icon={ChevronRight}
        label="Next label"
        keys="tab"
        size={small ? "md" : "sm"}
        variant={small ? "secondary" : "ghost"}
        onClick={() => go(1)}
      />
      {chosen.some(isSuggestion) && <Right onRight={right} />}
    </>
  );
  const fields =
    same && owner.attributes?.length ? (
      <Attributes owner={owner} labels={chosen} keys="digits" />
    ) : (
      <p className="text-caption text-ink-3">
        {same ? `Nothing is asked about ${owner.name}` : "These are of different classes"}
      </p>
    );
  const asked = (
    <div className="space-y-2 empty:hidden">
      {chosen.length === 1 && above?.(first)}
      {fields}
    </div>
  );
  const line = (
    <>
      <span className="flex min-w-0 items-center gap-2 font-[560]">
        <Swatch color={owner.color} className="size-3" />
        <span className="truncate">{name}</span>
      </span>
      {at >= 0 && (
        <span className="num ml-1 whitespace-nowrap text-caption text-ink-3">
          {passed + 1} of {count}
        </span>
      )}
      <span className="flex-1 md:min-w-6" />
      {steps}
    </>
  );
  return (
    <div
      ref={card}
      role="group"
      aria-label="One label after the other"
      onKeyDown={(e) => {
        // A text that is finished, see Words. There is nothing else to do for this label.
        if (e.key === "Enter" && e.target instanceof HTMLTextAreaElement && e.defaultPrevented)
          right();
      }}
      onPointerDown={(e) => {
        swipe.current = e.pointerType === "touch" ? e.clientX : null;
      }}
      onPointerUp={(e) => {
        const by = swipe.current === null ? 0 : e.clientX - swipe.current;
        swipe.current = null;
        if (Math.abs(by) > SWIPE) go(by < 0 ? 1 : -1);
      }}
      onPointerCancel={() => {
        swipe.current = null;
      }}
      className={cn(
        "touch-pan-y",
        small ? "max-h-[46dvh] shrink-0 overflow-y-auto px-3 pt-1 pb-3" : "flex min-w-0",
      )}
    >
      {small ? (
        <>
          <div className="flex items-center gap-2 pb-2">{line}</div>
          {asked}
        </>
      ) : (
        <Bar
          label="What is asked about it"
          above={asked}
          className={hasWords(owner.attributes) ? "w-128" : "min-w-96"}
        >
          {line}
        </Bar>
      )}
    </div>
  );
}
