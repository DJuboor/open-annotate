/** The classes in one row above the sheet of a phone, where the thumb is. */
import { ChevronDown, Plus, Search } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import type { Remark } from "@/lib/labels";
import { useShortcuts } from "@/lib/shortcuts";
import {
  Button,
  IconButton,
  Menu,
  type Option,
  OptionList,
  Popover,
  Segmented,
  Swatch,
} from "@/ui";
import { useEditor, useSession } from "../context";
import type { ObjectClass } from "../types";
import { useClassRows, useClassTree, useKeptDigits } from "./classList";
import { useLikelyChosen } from "./likely";
import { REMARKS, type Remarks, useRemarks } from "./remarks";

/** With fewer classes, looking through them is quicker than typing. */
export const SEARCH_FROM = 9;
const CHIPS = 40; // nobody swipes past more, and hundreds slow down every change

/** Turns classes into options of a list to search, each with the headings it stands under. */
export function useClassOptions(): (classes: ObjectClass[]) => Option[] {
  const tree = useClassTree();
  return useMemo(() => {
    const above = new Map(tree.map((t) => [t.item.id, t.headings.map((h) => h.name).join(", ")]));
    return (classes) =>
      classes.map((item) => ({
        value: item.id,
        text: item.name,
        note: above.get(item.id),
        hint: item.description ?? undefined,
        label: (
          <span className="flex items-center gap-2.5">
            <Swatch color={item.color} />
            {item.name}
          </span>
        ),
      }));
  }, [tree]);
}

const CHIP =
  "flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-surface px-3.5 font-[560] text-small transition-colors";

/** The key of a class, quiet, because nobody reads it twice. */
export const Digit = ({ children }: { children?: string }) =>
  children ? (
    <span className="num ml-1 font-[480] text-ink-3 text-micro pointer-coarse:hidden">
      {children}
    </span>
  ) : null;

/** One class to tap, in a row of them. */
export function ClassChip({
  item,
  pressed,
  isNext,
  onClick,
  className,
  children,
}: {
  item: ObjectClass;
  pressed: boolean;
  /** Nobody used it here yet, and it is the next in a numbered group. */
  isNext?: boolean;
  onClick: () => void;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        CHIP,
        isNext && "text-ink-3",
        pressed && "bg-accent-soft text-accent-ink ring-1 ring-accent/50",
        className,
      )}
    >
      {isNext ? <Plus aria-hidden className="size-3.5" /> : <Swatch color={item.color} />}
      {item.name}
      {children}
    </button>
  );
}

const saidFirst = (classes: ObjectClass[], remarks: Remarks, what: Remark): ObjectClass[] => {
  const said = classes.filter((c) => remarks.of(c.id) === what);
  return [...said, ...classes.filter((c) => remarks.of(c.id) !== what)];
};

/** Finds a class by its name, or by what it means. */
export function FindClass({
  classes,
  remarks,
  more,
  onPick,
  onOpenChange,
}: {
  classes: ObjectClass[];
  /** Lets people say about a class that it is not there, or that not every one is marked. */
  remarks?: Remarks;
  /** How many of them are not in view, where it stands right at the work and C opens it. */
  more?: number;
  onPick: (id: string) => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, show] = useState(false);
  const setOpen = (open: boolean) => {
    show(open);
    onOpenChange?.(open);
  };
  useShortcuts([{ keys: "c", run: () => setOpen(true) }], !!more);
  const optionsOf = useClassOptions();
  const [what, setWhat] = useState<Remark | "label">("label");
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="start"
      className="flex w-72 flex-col p-0"
      trigger={
        more ? (
          <Button
            size="xs"
            variant="ghost"
            icon={Search}
            aria-label="Find a class"
            className="h-8 pointer-coarse:h-11"
          >
            {more} more
            <Digit>C</Digit>
          </Button>
        ) : (
          <IconButton icon={Search} label="Find a class" variant="secondary" />
        )
      }
    >
      {!!remarks?.offered.length && (
        <Segmented
          aria-label="What to say about a class"
          className="m-2 mb-1"
          value={what}
          onChange={setWhat}
          options={[
            { value: "label", label: "Label it" },
            ...remarks.offered.map((r) => ({
              value: r,
              label: REMARKS[r].tab,
              title: REMARKS[r].say,
            })),
          ]}
        />
      )}
      <OptionList
        key={what}
        className="max-h-80"
        stays={what !== "label"}
        chosen={
          what === "label" || !remarks
            ? undefined
            : new Set(classes.filter((c) => remarks.of(c.id) === what).map((c) => c.id))
        }
        options={optionsOf(
          what === "label" || !remarks ? classes : saidFirst(classes, remarks, what),
        )}
        onPick={(id) => {
          if (what !== "label") return remarks?.toggle(id, what);
          onPick(id);
          setOpen(false);
        }}
      />
    </Popover>
  );
}

/** The classes in one row. The one for the next label is marked and in sight. */
export function ClassChips() {
  const session = useSession();
  const tree = useClassTree();
  const rows = useClassRows();
  const remarks = useRemarks();
  useLikelyChosen();
  useKeptDigits(rows);
  const active = useEditor((s) => s.activeClass);
  const readOnly = useEditor((s) => s.readOnly);
  const row = useRef<HTMLDivElement>(null);
  const markable = useMemo(
    () => tree.map((t) => t.item).filter((item) => item.kinds.length),
    [tree],
  );
  const chips = rows.filter((r) => !r.group && remarks.of(r.item.id) !== "absent");
  const place = chips.findIndex((r) => r.item.id === active);
  const shown =
    place < CHIPS ? chips.slice(0, CHIPS) : [chips[place]!, ...chips.slice(0, CHIPS - 1)];
  const groups = rows.filter((r) => r.group);
  const folds = groups.some((r) => r.group?.keys);
  const open = groups.findLast((r) => r.group?.open);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another chip is marked, or it moved
  useEffect(() => {
    const chip = row.current?.querySelector<HTMLElement>("[aria-pressed=true]");
    if (chip) row.current!.scrollTo({ left: chip.offsetLeft - 32, behavior: "smooth" });
  }, [active, place]);
  if (readOnly || markable.length < 2) return null;
  return (
    <div className="flex h-12 items-center gap-1.5 pt-1 pl-3">
      {/* Beside the row and not in it: what opened a list gets the focus back, and is scrolled to. */}
      {(markable.length >= SEARCH_FROM || remarks.offered.length > 0) && (
        <FindClass classes={markable} remarks={remarks} onPick={(id) => session.pickClass(id)} />
      )}
      {folds && (
        <Menu
          align="start"
          trigger={
            <button
              type="button"
              className={cn(CHIP, "max-w-36 shrink-0 bg-transparent px-2 text-ink-2")}
            >
              <span className="truncate">{open?.item.name ?? "Groups"}</span>
              <ChevronDown aria-hidden className="size-3.5 shrink-0 text-ink-3" />
            </button>
          }
          items={groups.map(({ item }) => ({
            label: item.name,
            checked: item === open?.item,
            onSelect: () => session.openGroup(item.id),
          }))}
        />
      )}
      <div
        ref={row}
        role="group"
        aria-label="Class of the next label"
        className="scroll-x relative flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-l-full pr-3 [&>*]:shrink-0"
      >
        {shown.map(({ item, isNext }) => (
          <ClassChip
            key={item.id}
            item={item}
            isNext={isNext}
            pressed={active === item.id}
            onClick={() => session.pickClass(item.id)}
          />
        ))}
      </div>
    </div>
  );
}
