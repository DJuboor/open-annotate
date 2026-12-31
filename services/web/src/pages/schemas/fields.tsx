/** Parts of forms that classes, attributes, questions and relations share. */
import { CircleDot, Plus, Text, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { ChoiceButton } from "@/editor/panels";
import { cn } from "@/lib/cn";
import { listed } from "@/lib/format";
import { answersOf } from "@/lib/labels";
import { IconButton, Input, Kbd, Popover, Select, Swatch, TextButton } from "@/ui";
import { nextColors } from "./colors";
import {
  type Attribute,
  type Option,
  optionsFrom,
  type Question,
  type ShowIf,
  settleIds,
  titleOf,
} from "./edits";
import { Grip, orderLook, useOrder } from "./order";

/** The color of a class, with colors to choose that are easy to tell from the others. */
export function ColorButton({
  color,
  others,
  onChange,
  label,
  size = "md",
}: {
  color: string | null | undefined;
  others: (string | null | undefined)[];
  onChange: (color: string) => void;
  label: string;
  size?: "sm" | "md";
}) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState<string | null>(null);
  const suggested = open ? nextColors(others, 16) : [];
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      className="w-56"
      trigger={
        <button
          type="button"
          aria-label={label}
          title={label}
          className={cn(
            "grid shrink-0 place-items-center rounded-sm border border-line-2 bg-surface transition-colors hover:border-ink-4",
            size === "md" ? "size-9" : "size-7",
          )}
        >
          <Swatch
            color={color ?? "var(--ink-4)"}
            className={size === "md" ? "size-4.5" : "size-3.5 rounded-full"}
          />
        </button>
      }
    >
      <p className="mb-2 text-caption text-ink-3">Easy to tell from the others</p>
      <div className="grid grid-cols-8 gap-1.5">
        {suggested.map((c) => (
          <button
            key={c}
            type="button"
            aria-label={c}
            aria-pressed={c === color}
            onClick={() => {
              onChange(c);
              setOpen(false);
            }}
            className="aspect-square rounded-xs outline-offset-2 hover:outline-2 hover:outline-ink-4 aria-pressed:outline-2 aria-pressed:outline-ink"
            style={{ background: c }}
          />
        ))}
      </div>
      <div className="mt-3 flex items-center gap-2">
        <input
          type="color"
          aria-label="Any color"
          value={color ?? "#808080"}
          onChange={(e) => onChange(e.target.value.toUpperCase())}
          className="size-7 shrink-0 cursor-pointer rounded-sm border-0 bg-transparent p-0"
        />
        <Input
          size="xs"
          aria-label="Color as a number"
          value={typed ?? color ?? ""}
          onBlur={() => setTyped(null)}
          onChange={(e) => {
            setTyped(e.target.value);
            const hex = `#${e.target.value.replace("#", "")}`.toUpperCase();
            if (/^#[0-9A-F]{6}$/.test(hex)) onChange(hex);
          }}
          className="font-mono"
        />
      </div>
    </Popover>
  );
}

/** Moves the focus to another input of the same list. */
function focusRow(from: HTMLElement, by: number): void {
  const rows = [...from.closest("[data-rows]")!.querySelectorAll<HTMLInputElement>("[data-row]")];
  const next = rows[rows.indexOf(from as HTMLInputElement) + by];
  next?.focus();
}

/** Options in order, written like a list: Enter starts the next, pasting lines adds them all. */
export function OptionList({
  options,
  onChange,
  published,
  problem,
  digits = false,
  several = false,
  label,
}: {
  options: Option[];
  onChange: (options: Option[], moved?: Map<string, string>) => void;
  /** Ids that stay as they are when the name changes. */
  published: ReadonlySet<string>;
  problem?: string;
  /** Shows the digit that chooses it. */
  digits?: boolean;
  /** More than one can be chosen, so an option can exclude the others. */
  several?: boolean;
  label: string;
}) {
  const box = useRef<HTMLFieldSetElement>(null);
  const id = useId();
  const [described, setDescribed] = useState<ReadonlySet<string>>(new Set());
  const [focus, setFocus] = useState<number | null>(null);
  useEffect(() => {
    if (focus === null) return;
    box.current?.querySelectorAll<HTMLInputElement>("[data-row]")[focus]?.focus();
    setFocus(null);
  }, [focus]);

  const alone = options.filter((o) => o.alone);
  const put = (at: number, names: string[]) => {
    onChange([...options.slice(0, at), ...optionsFrom(names, options), ...options.slice(at)]);
    setFocus(at + names.length - 1);
  };
  const edit = (at: number, part: Partial<Option>) =>
    onChange(options.map((o, i) => (i === at ? { ...o, ...part } : o)));
  const move = (at: number, to: number) => {
    if (to < 0 || to >= options.length) return;
    const next = [...options];
    next.splice(to, 0, ...next.splice(at, 1));
    onChange(next);
    setFocus(to);
  };
  const order = useOrder(move);
  const settle = () => {
    // Enter starts the next row, and whoever is done leaves it empty.
    const filled = options.filter((o) => o.name.trim() || o.description || published.has(o.id));
    const { list, moved } = settleIds(filled, published);
    if (moved.size || filled.length < options.length) onChange(list, moved);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>, at: number) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step) {
      e.preventDefault();
      if (e.altKey) move(at, at + step);
      else focusRow(e.currentTarget, step);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (options[at]!.name.trim()) put(at + 1, [""]);
    } else if (e.key === "Backspace" && !options[at]!.name) {
      e.preventDefault();
      onChange(options.filter((_, i) => i !== at));
      setFocus(Math.max(0, at - 1));
    }
  };

  return (
    <fieldset
      ref={box}
      aria-label={label}
      data-rows
      onBlur={(e) => {
        // In another window, the row they were in waits for them to come back.
        if (document.hasFocus() && !e.currentTarget.contains(e.relatedTarget)) settle();
      }}
    >
      <ul className="space-y-1">
        {options.map((o, i) => (
          <li key={i} className={cn("group/row", orderLook(order, i, options.length))}>
            <div className="flex items-center gap-1">
              <Grip order={order} index={i} />
              {digits && (
                <span className="mr-0.5 grid w-4.5 shrink-0 place-items-center pointer-coarse:hidden">
                  {i < 9 && <Kbd keys={String(i + 1)} />}
                </span>
              )}
              <Input
                data-row
                size="xs"
                aria-label={`${label} ${i + 1}`}
                placeholder="Write an option"
                value={o.name}
                onChange={(e) => edit(i, { name: e.target.value })}
                onKeyDown={(e) => onKeyDown(e, i)}
                onPaste={(e) => {
                  const lines = e.clipboardData.getData("text/plain").split(/\r?\n/);
                  const names = lines.map((l) => l.trim()).filter(Boolean);
                  if (names.length < 2) return;
                  e.preventDefault();
                  if (o.name) return put(i + 1, names);
                  const rest = options.filter((_, k) => k !== i);
                  onChange([...rest.slice(0, i), ...optionsFrom(names, rest), ...rest.slice(i)]);
                  setFocus(i + names.length - 1);
                }}
              />
              {several && (
                <IconButton
                  icon={CircleDot}
                  size="xs"
                  label={o.alone ? "Excludes the others" : "Let it exclude the others"}
                  pressed={o.alone || undefined}
                  onClick={() => edit(i, { alone: !o.alone })}
                  className={cn(
                    !o.alone && "opacity-0 pointer-coarse:opacity-100",
                    "focus-visible:opacity-100 group-hover/row:opacity-100",
                  )}
                />
              )}
              <IconButton
                icon={Text}
                size="xs"
                label="Describe it"
                pressed={described.has(o.id) || undefined}
                onClick={() => {
                  const next = new Set(described);
                  if (!next.delete(o.id)) next.add(o.id);
                  setDescribed(next);
                }}
                className={cn(
                  !o.description && !described.has(o.id) && "opacity-0 pointer-coarse:opacity-100",
                  "focus-visible:opacity-100 group-hover/row:opacity-100",
                )}
              />
              <IconButton
                icon={X}
                size="xs"
                label="Remove"
                onClick={() => onChange(options.filter((_, k) => k !== i))}
                className="in-[fieldset:disabled]:hidden opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100"
              />
            </div>
            {(o.description || described.has(o.id)) && (
              <Input
                size="xs"
                aria-label={`What ${o.name} means`}
                placeholder="What it means, for the people who label"
                value={o.description ?? ""}
                onChange={(e) => edit(i, { description: e.target.value || null })}
                className="mt-1 ml-5 w-[calc(100%-1.25rem)] border-transparent bg-pressed/50 text-ink-2"
              />
            )}
          </li>
        ))}
      </ul>
      <TextButton
        className="in-[fieldset:disabled]:hidden mt-1.5 ml-5 inline-flex items-center gap-1 text-small"
        onClick={() => put(options.length, [""])}
        aria-describedby={problem ? `${id}-problem` : undefined}
      >
        <Plus className="size-3.5" aria-hidden />
        Add an option
      </TextButton>
      {several && alone.length > 0 && (
        <p className="mt-1 ml-5 text-ink-3 text-small">
          With {listed(alone.map((o) => `“${o.name}”`))}, nothing else can be chosen.
        </p>
      )}
      {problem && (
        <p id={`${id}-problem`} role="alert" className="mt-1 ml-5 text-bad text-small">
          {problem}
        </p>
      )}
    </fieldset>
  );
}

type Conditional = Attribute | Question;

/** When something is asked: always, or only after certain answers to something else. */
export function ShownWhen({
  value,
  onChange,
  others,
  problem,
}: {
  value: ShowIf | null | undefined;
  onChange: (value: ShowIf | null) => void;
  /** What stands next to it. */
  others: Conditional[];
  problem?: string;
}) {
  const possible = others.filter((o) => answersOf(o).length);
  const other = others.find((o) => o.id === value?.field);
  if (!possible.length && !value) return null;
  const answers = other ? answersOf(other) : [];
  return (
    <div className="space-y-2">
      <Select
        aria-label="When it is asked"
        size="sm"
        value={value?.field ?? "always"}
        onChange={(id) => {
          const next = possible.find((o) => o.id === id);
          // What a follow-up asks about is most often what went wrong.
          const first = next && (next.type === "boolean" ? [false] : [answersOf(next)[0]!.value]);
          onChange(next ? { field: next.id, any_of: first! } : null);
        }}
        options={[
          { value: "always", label: "Always" },
          ...possible.map((o) => ({ value: o.id, label: `Only after “${titleOf(o)}”` })),
          ...(value && !possible.some((o) => o.id === value.field)
            ? [{ value: value.field, label: "Only after a question that is gone" }]
            : []),
        ]}
      />
      {value && answers.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-small">
          <span className="mr-1 text-ink-3">is</span>
          {answers.map((a) => (
            <ChoiceButton
              key={String(a.value)}
              pressed={value.any_of.includes(a.value)}
              onClick={() =>
                onChange({
                  ...value,
                  any_of: value.any_of.includes(a.value)
                    ? value.any_of.filter((v) => v !== a.value)
                    : [...value.any_of, a.value],
                })
              }
            >
              {a.name}
            </ChoiceButton>
          ))}
        </div>
      )}
      {problem && (
        <p role="alert" className="text-bad text-small">
          {problem}
        </p>
      )}
    </div>
  );
}

/** A condition in words, such as "only after “Occluded” is Yes". */
export function whenOf(show_if: ShowIf, others: Conditional[]): string {
  const other = others.find((o) => o.id === show_if.field);
  if (!other) return "only after something that is gone";
  const names = answersOf(other)
    .filter((a) => show_if.any_of.includes(a.value))
    .map((a) => a.name);
  return `only after “${titleOf(other)}” is ${names.join(" or ") || "…"}`;
}
