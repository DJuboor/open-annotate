/** What is selected: its class, its attributes, and where it came from. */
import { Check, Trash2, TriangleAlert } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { cn } from "@/lib/cn";
import { percent, plural } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { Badge, Button, Combobox, IconButton, Kbd, Swatch } from "@/ui";
import { useClasses, useEditor, useOutdated, useProblems, useSession } from "../context";
import { needsSpeaker, shownAttributes } from "../required";
import { type Attribute, isSuggestion, type Label, type ObjectClass } from "../types";
import { keysFor } from "./attributeKeys";
import { Chord } from "./Choices";
import { ChoiceButton, toggled, ValueField } from "./fields";
import { PanelSection } from "./Section";

/** Where the attributes of a label are, when they are not all on the label itself. */
export interface AttributeStore {
  read(label: Label): Readonly<Record<string, unknown>>;
  /** The label with another value. undefined takes the value away. */
  write(label: Label, attribute: Attribute, value: unknown): Label;
  /** Words next to the name of an attribute, such as "from this frame on". */
  note?(attribute: Attribute, label: Label): string | null;
}

const ON_THE_LABEL: AttributeStore = {
  read: (label) => label.attributes,
  write: (label, { id }, value) => {
    const { [id]: _, ...rest } = label.attributes;
    return { ...label, attributes: value === undefined ? rest : { ...rest, [id]: value } } as Label;
  },
};

/** Whether something has been selected for a moment. Before that, a second click may follow. */
function useSettled(isSelected: boolean): boolean {
  const [settled, setSettled] = useState(isSelected);
  useEffect(() => {
    if (!isSelected) return setSettled(false);
    const timer = setTimeout(() => setSettled(true), 350);
    return () => clearTimeout(timer);
  }, [isSelected]);
  return settled;
}

/** The selected labels, without links and answers. */
export function useChosen(): Label[] {
  const selected = useEditor((s) => s.selected);
  const labels = useEditor((s) => s.labels);
  return useMemo(
    () =>
      [...selected]
        .map((id) => labels.get(id))
        .filter((l): l is Label => !!l && l.kind !== "relation" && l.kind !== "answer"),
    [selected, labels],
  );
}

/** Changes an attribute of labels in one step. An empty value takes it away. */
function useSetter(labels: Label[], store: AttributeStore) {
  const session = useSession();
  return (attribute: Attribute, value: unknown) =>
    session.change(
      (draft) => {
        for (const { id } of labels) {
          const label = draft.get(id);
          if (!label) continue;
          const empty = value == null || value === "" || (Array.isArray(value) && !value.length);
          draft.put(store.write(label, attribute, empty ? undefined : value));
        }
      },
      attribute.type === "text" || attribute.type === "number"
        ? `attribute:${labels[0]?.id}:${attribute.id}`
        : undefined,
    );
}

/** Where the value of an attribute is typed. */
export const fieldOf = (root: ParentNode, attributeId: string): HTMLElement | null =>
  root.querySelector(`[data-attribute="${CSS.escape(attributeId)}"] :is(input, textarea)`);

/**
 * Digits that set the attributes of what is selected. Give it what the fields are in, because a key
 * can only go to the field where something has to be typed.
 */
export function useAttributeKeys(
  labels: Label[],
  {
    held,
    enabled = true,
    fields,
  }: {
    /** What is held with a digit: Alt while digits alone mean classes, hold where people type. */
    held?: "alt" | "hold";
    enabled?: boolean;
    fields: { readonly current: ParentNode | null };
  },
): void {
  const classes = useClasses();
  const readOnly = useEditor((s) => s.readOnly);
  const set = useSetter(labels, ON_THE_LABEL);
  const [first] = labels;
  const owner = first && classes.get(first.class_id);
  const same = labels.every((l) => l.class_id === first?.class_id);
  const all = (same && owner?.attributes) || [];
  const shown = new Set(first ? shownAttributes(all, first).map((a) => a.id) : []);
  const keys = keysFor(all);
  const run = (attribute: Attribute, option?: string) => {
    if (!first || !shown.has(attribute.id)) return;
    const value = first.attributes[attribute.id];
    if (attribute.type === "boolean") set(attribute, value !== true);
    else if (option === undefined) fields.current && fieldOf(fields.current, attribute.id)?.focus();
    else if (attribute.type === "multiselect")
      set(attribute, toggled(attribute.options, value, option));
    else set(attribute, value === option ? null : option);
  };
  useShortcuts(
    all.flatMap((attribute) =>
      [undefined, ...(attribute.options ?? []).map((o) => o.id)].flatMap((option) => {
        const key = keys.get(option === undefined ? attribute.id : `${attribute.id}/${option}`);
        if (!key) return [];
        const name = attribute.options?.find((o) => o.id === option)?.name;
        return {
          keys: held ? `${held}+${key}` : key,
          label: name ? `${attribute.name}: ${name}` : attribute.name,
          group: owner?.name ?? "Attributes",
          inFields: held === "hold",
          run: () => run(attribute, option),
        };
      }),
    ),
    enabled && !readOnly && keys.size > 0,
  );
}

export function Inspector({
  details,
  several,
  attributes,
  active,
  actions,
  keys,
  onRight,
  onDelete,
  rightKeys = "enter",
  belowList = false,
}: {
  /**
   * It comes after the list of labels, so the rows stay where they are when it opens. It opens a
   * moment late, because it may cover the row that somebody is about to click a second time.
   */
  belowList?: boolean;
  /** The attribute that digits set now, where an editor fills them in with the keyboard. */
  active?: string | null;
  /** What only this editor knows about a label, such as its size in pixels. */
  details?: (label: Label) => ReactNode;
  /** The same when more than one is selected. */
  several?: (labels: Label[]) => ReactNode;
  attributes?: AttributeStore;
  /** What only this editor can do with the selected labels. */
  actions?: ReactNode;
  /** The keys of attributes, where this editor has them. */
  keys?: "alt";
  /** Says that the selected suggestions are right, where nothing beside the label does. */
  onRight?: () => void;
  /** Deletes them, where something else goes with them. */
  onDelete?: () => void;
  /** Its key, or null where that does something else. */
  rightKeys?: string | null;
}) {
  const session = useSession();
  const classes = useClasses();
  const selected = useEditor((s) => s.selected);
  const readOnly = useEditor((s) => s.readOnly);
  const outdated = useOutdated();
  const chosen = useChosen();
  const first = chosen[0];
  const settled = useSettled(!!first);
  // Nobody is about to click a row right after drawing.
  if (!first || (belowList && !settled && !session.isDone(first.id))) return null;
  const owner = classes.get(first.class_id);
  const sameClass = chosen.every((l) => l.class_id === first.class_id);
  const fitting = [...classes.values()].filter((c) =>
    chosen.every((l) => c.kinds.includes(l.kind)),
  );
  const isOld = chosen.some((l) => outdated.some((p) => p.annotation_id === l.id));
  const suggested = chosen.filter(isSuggestion);
  const about = chosen.length === 1 ? details?.(first) : several?.(chosen);

  const section = (
    <PanelSection
      name="selected"
      title={
        chosen.length === 1
          ? needsSpeaker(first)
            ? "Who speaks?"
            : session.nameOf(first.class_id)
          : `${plural(chosen.length, "label")} selected`
      }
      actions={
        !readOnly && (
          <IconButton
            icon={Trash2}
            label="Delete"
            keys="delete"
            size="xs"
            onClick={onDelete ?? (() => session.remove(chosen.map((l) => l.id)))}
          />
        )
      }
    >
      <div className="max-h-[46vh] space-y-3 overflow-y-auto px-4 pb-4 max-md:max-h-none">
        {isOld && (
          <p className="flex gap-2 text-bad">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            {chosen.length > 1
              ? "Some of these are not used any more."
              : owner
                ? `${owner.name} is not marked this way any more.`
                : "This class is not used any more."}
            {!readOnly && " Choose another one, or delete it."}
          </p>
        )}
        {fitting.length > (isOld ? 0 : 1) && !readOnly && (
          <Combobox
            aria-label="Class"
            className="h-8 text-small"
            value={(sameClass && !isOld && first.class_id) || null}
            placeholder={
              isOld ? "Choose another class" : sameClass ? "Say who speaks" : "Several classes"
            }
            onChange={(id) => session.reclass(selected, id)}
            options={fitting.map((c) => ({
              value: c.id,
              text: c.name,
              label: <ClassOption item={c} />,
            }))}
          />
        )}
        {sameClass && owner && (
          <Attributes
            owner={owner}
            labels={chosen}
            store={attributes}
            active={active}
            keys={keys}
          />
        )}
        {actions ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            {about}
            {actions}
          </div>
        ) : (
          about
        )}
        {suggested.length > 0 && (
          <div className="flex items-center gap-2 text-caption text-ink-3">
            <Badge>Suggested</Badge>
            <span className="flex-1">
              {chosen.length === 1 &&
                first.confidence != null &&
                `${percent(first.confidence)} sure`}
            </span>
            {onRight && (
              <Button size="sm" icon={Check} onClick={onRight}>
                This is right
                {rightKeys && (
                  <span className="pointer-coarse:hidden">
                    <Kbd keys={rightKeys} />
                  </span>
                )}
              </Button>
            )}
          </div>
        )}
      </div>
    </PanelSection>
  );
  if (!belowList) return section;
  return <div className="sticky bottom-0 z-10 shrink-0 bg-surface">{section}</div>;
}

function ClassOption({ item }: { item: ObjectClass }) {
  return (
    <span className="flex items-center gap-2">
      <Swatch color={item.color} />
      {item.name}
    </span>
  );
}

/** The attributes of one label, or of several of the same class at once. */
export function Attributes({
  owner,
  labels,
  store = ON_THE_LABEL,
  active,
  keys: how,
  className,
}: {
  owner: ObjectClass;
  labels: Label[];
  store?: AttributeStore;
  active?: string | null;
  /**
   * Shows the keys of useAttributeKeys: digits, or Alt with a digit. In a label with words to
   * write, both are held with another key: see hasWords.
   */
  keys?: "digits" | "alt";
  className?: string;
}) {
  const readOnly = useEditor((s) => s.readOnly);
  const problems = useProblems();
  const set = useSetter(labels, store);
  const first = labels[0]!;
  const shown = shownAttributes(owner.attributes, { attributes: store.read(first) });
  if (!shown.length) return null;
  const numbered = how === "digits";
  const known = how ? keysFor(owner.attributes ?? []) : null;
  const isWritten = hasWords(owner.attributes);
  const held = isWritten ? "hold+" : numbered ? "" : "alt+";
  const keyOf = (place: string) => {
    const key = known?.get(place);
    return key && `${held}${key}`;
  };

  const one = (attribute: Attribute) => {
    const value = store.read(first)[attribute.id];
    const mixed = labels.some(
      (l) => JSON.stringify(store.read(l)[attribute.id]) !== JSON.stringify(value),
    );
    const note = store.note?.(attribute, first);
    const wrong = problems.some(
      (p) => p.field === attribute.id && labels.some((l) => l.id === p.annotation_id),
    );
    if (isFlag(attribute, numbered)) {
      const open = value === undefined && attribute.default == null;
      return (
        <ChoiceButton
          key={attribute.id}
          pressed={value === true && !mixed}
          disabled={readOnly}
          keys={keyOf(attribute.id)}
          title={open ? "Nobody has said yet" : undefined}
          onClick={() => set(attribute, value !== true || mixed)}
          className={cn(
            open && "outline-1 outline-ink-4 outline-dashed -outline-offset-1",
            wrong && "outline-bad",
          )}
        >
          <span>
            {attribute.name}
            {mixed && <span className="text-ink-3"> · differs</span>}
            {note && <span className="text-ink-3"> · {note}</span>}
          </span>
        </ChoiceButton>
      );
    }
    const ownKey = keyOf(attribute.id);
    return (
      <div
        key={attribute.id}
        data-attribute={attribute.id}
        data-active={active === attribute.id || undefined}
        className={cn(
          active === attribute.id && "-mx-2 rounded-md bg-accent-soft/50 p-2 ring-1 ring-accent/45",
        )}
      >
        <p className={cn("mb-1 text-caption text-ink-2", wrong && "font-medium text-bad")}>
          {attribute.name}
          {attribute.required && <span className="text-ink-3"> · required</span>}
          {mixed && <span className="text-ink-3"> · differs</span>}
          {note && <span className="text-ink-3"> · {note}</span>}
          {ownKey?.includes("+") && (
            <span className="ml-1.5">
              <Chord keys={ownKey} />
            </span>
          )}
        </p>
        <ValueField
          aria-label={attribute.name}
          field={attribute}
          value={mixed ? null : (value ?? null)}
          disabled={readOnly}
          numbered={active === undefined ? undefined : active === attribute.id}
          oneLine
          keysOf={(option) => keyOf(`${attribute.id}/${option}`)}
          onChange={(v) => set(attribute, v)}
        />
      </div>
    );
  };

  // Flags that follow each other share a row. Everything else has one of its own.
  const rows: Attribute[][] = [];
  for (const attribute of shown) {
    const flag = isFlag(attribute, numbered);
    const last = rows.at(-1);
    if (flag && last && isFlag(last[0]!, numbered)) last.push(attribute);
    else rows.push([attribute]);
  }
  return (
    <div className={cn("space-y-3", className)}>
      {rows.map((row) =>
        isFlag(row[0]!, numbered) ? (
          <div key={row[0]!.id} className="flex flex-wrap gap-1.5">
            {row.map(one)}
          </div>
        ) : (
          one(row[0]!)
        ),
      )}
    </div>
  );
}

/** Whether something is written about a label. Then digits belong into the text. */
export const hasWords = (attributes: Attribute[] | undefined): boolean =>
  !!attributes?.some((a) => a.type === "text");

/**
 * Whether a yes or no is one button that is on or off. Without a default, nobody can tell a no from
 * an open question then, so it stays two buttons where people do not go through the labels.
 */
const isFlag = (attribute: Attribute, oneByOne: boolean): boolean =>
  attribute.type === "boolean" && (oneByOne || typeof attribute.default === "boolean");
