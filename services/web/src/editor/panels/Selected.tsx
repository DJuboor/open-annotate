/** What is selected, in the bar below the work: its class, what is asked about it, and what to do. */
import { ChevronDown, Ellipsis, Trash2, TriangleAlert } from "lucide-react";
import { type ReactNode, useState } from "react";
import { cn } from "@/lib/cn";
import { percent, plural } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import {
  Button,
  IconButton,
  Menu,
  type MenuEntry,
  OptionList,
  Popover,
  Swatch,
  Tooltip,
} from "@/ui";
import { useClasses, useEditor, useNumbers, useOutdated, useSession } from "../context";
import { needsSpeaker, shownAttributes } from "../required";
import { useByHand, useReview } from "../review/hooks";
import { type Attribute, isSuggestion, type Label } from "../types";
import { Bar, Right } from "../WorkBar";
import { type AttributeStore, Attributes, fieldOf, inLine, useChosen } from "./Attributes";
import { SEARCH_FROM, useClassOptions } from "./ClassChips";
import { LinkButton, SameButton } from "./Relations";

export function Selected({
  attributes: store,
  asks,
  active,
  keys,
  above,
  note,
  actions,
  isBusy = false,
  isLong = false,
  more = [],
  onRight,
  rightKeys = "enter",
  onDelete,
}: {
  attributes?: AttributeStore;
  /** Which attributes belong here, where the editor has the others next to the work. */
  asks?: (attribute: Attribute) => boolean;
  /** The attribute that digits set now, where an editor fills them in with the keyboard. */
  active?: string | null;
  /** The keys of attributes, where this editor has them. */
  keys?: "alt";
  /** What only this editor asks or says about a label, above everything else. */
  above?: ReactNode;
  /** A few words beside the name, such as how large the thing is. */
  note?: ReactNode;
  /** What people do most with these labels. */
  actions?: ReactNode;
  /** These need the whole line, so what is asked stands above it. */
  isBusy?: boolean;
  /** What is written about it has no room in one line, so it stands above it. */
  isLong?: boolean;
  /** What they do now and then. */
  more?: MenuEntry[];
  /** Says that the selected suggestions are right. */
  onRight?: () => void;
  /** Its key, or null where that does something else. */
  rightKeys?: string | null;
  /** Deletes them, where something else goes with them. */
  onDelete?: () => void;
}) {
  const session = useSession();
  const classes = useClasses();
  const readOnly = useEditor((s) => s.readOnly);
  const chosen = useChosen();
  const [first] = chosen;
  const isByHand = useReview((s) => s.editing) && !!first;
  const done = () => session.review!.done();
  useShortcuts([{ keys: "enter", label: "Done", group: "Review", run: done }], isByHand);
  useByHand("attribute", (_, name) => {
    const field = fieldOf(document, name!);
    field?.focus({ preventScroll: true });
    if (field instanceof HTMLTextAreaElement)
      field.setSelectionRange(field.value.length, field.value.length);
  });
  if (!first) return null;
  const owner = classes.get(first.class_id);
  const isAlike = chosen.every((l) => l.class_id === first.class_id);
  const all =
    isAlike && owner
      ? shownAttributes(owner.attributes, { attributes: (store ?? LABEL).read(first) })
      : [];
  const shown = asks ? all.filter(asks) : all;
  const isShort = active === undefined && !isBusy && !isLong && inLine(shown);
  const asked = asks && owner ? { ...owner, attributes: owner.attributes?.filter(asks) } : owner;
  const fields = { owner: asked!, labels: chosen, store, active, keys };
  const rows = shown.length > 0 && !isShort && (
    // Three lines are enough to compare. Whoever writes sees all of it.
    <Attributes {...fields} className={cn(isLong && "[&_textarea:not(:focus)]:max-h-18.5")} />
  );
  return (
    <Bar
      label="What is selected"
      onKeyDown={({ key, metaKey, ctrlKey, target }) => {
        // Enter ends the writing, and with it the change.
        const isInField = (target as Element).matches("[data-attribute] :is(input, textarea)");
        if (isByHand && isInField && key === "Enter" && !metaKey && !ctrlKey) done();
      }}
      className={cn(isLong && "w-160")}
      above={
        (above || rows) && (
          <div className="space-y-2">
            {above}
            {rows}
          </div>
        )
      }
    >
      <ClassOf labels={chosen} />
      {note && (
        <span className="num flex shrink-0 whitespace-nowrap text-ink-3 @max-[34rem]:hidden">
          {note}
        </span>
      )}
      {isShort && shown.length > 0 && (
        <span className="ml-1 flex min-w-0 items-center gap-1.5">
          <Attributes {...fields} only={shown} />
        </span>
      )}
      <span className="min-w-2 flex-1" />
      {actions}
      {!readOnly && (
        <>
          <SameButton />
          <LinkButton />
        </>
      )}
      {!readOnly && (
        <IconButton
          icon={Trash2}
          label={onRight ? "Remove" : "Delete"}
          keys="delete"
          onClick={onDelete ?? (() => session.remove(chosen.map((l) => l.id)))}
        />
      )}
      {more.some(Boolean) && (
        <Menu side="top" trigger={<IconButton icon={Ellipsis} label="More" />} items={more} />
      )}
      {isByHand ? (
        <Right onRight={done}>Done</Right>
      ) : (
        onRight && <Right onRight={onRight} keys={rightKeys} />
      )}
    </Bar>
  );
}

/** A few words about a label, such as when it begins, and the fields for exactly that behind them. */
export function Exact({
  label,
  shown,
  children,
}: {
  /** What the fields are, such as "Start and end". */
  label: string;
  shown: ReactNode;
  children: ReactNode;
}) {
  return (
    <Popover
      side="top"
      className="w-72 space-y-3"
      trigger={
        <Button
          variant="ghost"
          size="sm"
          aria-label={label}
          className="num shrink-0 px-1.5 font-normal text-ink-2"
        >
          {shown}
        </Button>
      }
    >
      {children}
    </Popover>
  );
}

const LABEL: Pick<AttributeStore, "read"> = { read: (label) => label.attributes };

/** The class of what is selected, which can be changed here as well. */
export function ClassOf({ labels }: { labels: Label[] }) {
  const session = useSession();
  const classes = useClasses();
  const numbers = useNumbers();
  const outdated = useOutdated();
  const readOnly = useEditor((s) => s.readOnly);
  const optionsOf = useClassOptions();
  const [isOpen, setOpen] = useState(false);
  const [first] = labels;
  if (!first) return null;
  const owner = classes.get(first.class_id);
  const isAlike = labels.every((l) => l.class_id === first.class_id);
  const isOld = labels.some((l) => outdated.some((p) => p.annotation_id === l.id));
  const fitting = [...classes.values()].filter((c) =>
    labels.every((l) => (c.kinds as string[]).includes(l.kind)),
  );
  const [suggested] = labels.length === 1 && isSuggestion(first) ? [first] : [];
  const name = needsSpeaker(first)
    ? "Who speaks?"
    : labels.length > 1
      ? plural(labels.length, "label")
      : session.nameOf(first.class_id);
  const what = (
    <>
      {isOld ? (
        <TriangleAlert aria-hidden className="text-bad" />
      ) : (
        isAlike && owner && <Swatch color={owner.color} className="size-3" />
      )}
      <span className="min-w-0 truncate">
        {name}
        {labels.length === 1 && !needsSpeaker(first) && (
          <span className="num font-normal text-ink-3"> {numbers.get(first.id)}</span>
        )}
      </span>
    </>
  );
  const sure = suggested && (
    <Tooltip content={`Suggested by ${session.suggestedBy(suggested.id) ?? "a model"}`}>
      <span className="num mr-1 shrink-0 text-caption text-ink-3 @max-[34rem]:hidden">
        {suggested.confidence == null ? "suggested" : `${percent(suggested.confidence)} sure`}
      </span>
    </Tooltip>
  );
  if (readOnly || fitting.length < (isOld ? 1 : 2))
    return (
      <>
        <span className="mr-1 flex min-w-0 items-center gap-2 font-[560] [&_svg]:size-4">
          {what}
        </span>
        {isOld && <span className="text-bad text-caption">No longer used</span>}
        {sure}
      </>
    );
  const options = optionsOf(fitting);
  const reclass = (id: string) =>
    session.reclass(
      labels.map((l) => l.id),
      id,
    );
  const trigger = (
    <Button
      variant="ghost"
      size="sm"
      aria-label={`${name}, change the class`}
      className="-ml-2 min-w-24 max-w-56 shrink gap-2 px-2 text-ink"
    >
      {what}
      <ChevronDown aria-hidden className="-ml-0.5 size-3.5! shrink-0 text-ink-3" />
    </Button>
  );
  return (
    <>
      {options.length < SEARCH_FROM ? (
        <Menu
          side="top"
          align="start"
          trigger={trigger}
          items={options.map(({ value, label }) => ({
            label,
            checked: isAlike && !isOld && value === first.class_id,
            onSelect: () => reclass(value),
          }))}
        />
      ) : (
        <Popover
          open={isOpen}
          onOpenChange={setOpen}
          side="top"
          className="flex w-72 flex-col p-0"
          trigger={trigger}
        >
          <OptionList
            className="max-h-80"
            chosen={new Set(isAlike ? [first.class_id] : [])}
            options={options}
            onPick={(id) => {
              reclass(id);
              setOpen(false);
            }}
          />
        </Popover>
      )}
      {isOld && <span className="text-bad text-caption">Choose another class</span>}
      {sure}
    </>
  );
}
