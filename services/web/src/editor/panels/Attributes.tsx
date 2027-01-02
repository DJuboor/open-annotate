/** What a label schema asks about a label: the fields for it, and the keys that fill them in. */
import { useMemo } from "react";
import { cn } from "@/lib/cn";
import { useShortcuts } from "@/lib/shortcuts";
import { useClasses, useEditor, useProblems, useSession } from "../context";
import { shownAttributes } from "../required";
import type { Attribute, Label, ObjectClass } from "../types";
import { keysFor } from "./attributeKeys";
import { ChoiceButton, toggled, ValueField } from "./fields";

/** Where the attributes of a label are, when they are not all on the label itself. */
export interface AttributeStore {
  read(label: Label): Readonly<Record<string, unknown>>;
  /** The label with another value. undefined takes the value away. */
  write(label: Label, attribute: Attribute, value: unknown): Label;
  /** Words next to the name of an attribute, such as "from here on". */
  note?(attribute: Attribute, label: Label): string | null;
}

const ON_THE_LABEL: AttributeStore = {
  read: (label) => label.attributes,
  write: (label, { id }, value) => {
    const { [id]: _, ...rest } = label.attributes;
    return { ...label, attributes: value === undefined ? rest : { ...rest, [id]: value } } as Label;
  },
};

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

/** The attributes of one label, or of several of the same class at once. */
export function Attributes({
  owner,
  labels,
  store = ON_THE_LABEL,
  active,
  keys: how,
  only,
  className,
}: {
  owner: ObjectClass;
  labels: Label[];
  store?: AttributeStore;
  /** The attribute that digits set now, where an editor fills them in with the keyboard. */
  active?: string | null;
  /**
   * The keys of useAttributeKeys: digits, which are shown, or Alt with a digit. In a label with
   * words to write, both are held with another key: see hasWords.
   */
  keys?: "digits" | "alt";
  /** Some of them, in one line: see inLine. */
  only?: readonly Attribute[];
  className?: string;
}) {
  const readOnly = useEditor((s) => s.readOnly);
  const problems = useProblems();
  const set = useSetter(labels, store);
  const first = labels[0]!;
  const shown = only ?? shownAttributes(owner.attributes, { attributes: store.read(first) });
  if (!shown.length) return null;
  const numbered = how === "digits";
  const known = how ? keysFor(owner.attributes ?? []) : null;
  const held = hasWords(owner.attributes) ? "hold+" : numbered ? "" : "alt+";
  const keyOf = (place: string) => {
    const key = known?.get(place);
    return key && `${held}${key}`;
  };
  const about = (attribute: Attribute) => {
    const value = store.read(first)[attribute.id];
    return {
      value,
      mixed: labels.some(
        (l) => JSON.stringify(store.read(l)[attribute.id]) !== JSON.stringify(value),
      ),
      note: store.note?.(attribute, first),
      wrong: problems.some(
        (p) => p.field === attribute.id && labels.some((l) => l.id === p.annotation_id),
      ),
    };
  };

  const flag = (attribute: Attribute) => {
    const { value, mixed, note, wrong } = about(attribute);
    const open = value === undefined && attribute.default == null;
    return (
      <ChoiceButton
        key={attribute.id}
        pressed={value === true && !mixed}
        disabled={readOnly}
        keys={keyOf(attribute.id)}
        title={open ? "Nobody has said yet" : (only && note) || undefined}
        onClick={() => set(attribute, value !== true || mixed)}
        className={cn(
          open && "outline-1 outline-ink-4 outline-dashed -outline-offset-1",
          wrong && "outline-bad",
        )}
      >
        <span>
          {attribute.name}
          {mixed && <span className="opacity-70"> · differs</span>}
          {note && !only && <span className="opacity-70"> · {note}</span>}
        </span>
      </ChoiceButton>
    );
  };
  const field = (attribute: Attribute) => {
    const { value, mixed } = about(attribute);
    return (
      <ValueField
        aria-label={attribute.name}
        field={attribute}
        value={mixed ? null : (value ?? null)}
        disabled={readOnly}
        numbered={active === undefined ? undefined : active === attribute.id}
        oneLine
        placeholder={only && attribute.name}
        keysOf={(option) => keyOf(`${attribute.id}/${option}`)}
        onChange={(v) => set(attribute, v)}
      />
    );
  };
  if (only)
    return only.map((attribute) => {
      if (isFlag(attribute, numbered)) return flag(attribute);
      // Words say what they are, and their name is in the field while it is empty.
      const { mixed, wrong } = about(attribute);
      return (
        <span
          key={attribute.id}
          data-attribute={attribute.id}
          title={attribute.name}
          className={cn(
            "flex min-w-0 items-center gap-2",
            attribute.type === "text" && "w-72 shrink",
          )}
        >
          {(attribute.type !== "text" || mixed || wrong) && (
            <Name of={attribute} {...about(attribute)} />
          )}
          <span className="min-w-0 flex-1 [&>textarea]:block">{field(attribute)}</span>
        </span>
      );
    });

  // Flags that follow each other share a row. Everything else has one of its own.
  const rows: Attribute[][] = [];
  for (const attribute of shown) {
    const last = rows.at(-1);
    if (isFlag(attribute, numbered) && last && isFlag(last[0]!, numbered)) last.push(attribute);
    else rows.push([attribute]);
  }
  return (
    <div
      className={cn(
        "grid grid-cols-[fit-content(9rem)_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5",
        className,
      )}
    >
      {rows.map((row) => {
        const [one] = row as [Attribute];
        if (isFlag(one, numbered))
          return (
            <div key={one.id} className="col-span-2 flex flex-wrap gap-1.5">
              {row.map(flag)}
            </div>
          );
        return (
          <div
            key={one.id}
            data-attribute={one.id}
            data-active={active === one.id || undefined}
            className={cn(
              "col-span-2 grid grid-cols-subgrid items-start",
              active === one.id && "-mx-1.5 rounded-sm bg-accent-soft/60 px-1.5 py-1",
            )}
          >
            <span className="flex min-h-8.5 items-center">
              <Name of={one} {...about(one)} />
            </span>
            {field(one)}
          </div>
        );
      })}
    </div>
  );
}

function Name({
  of: { name, required },
  mixed,
  note,
  wrong,
}: {
  of: Attribute;
  mixed: boolean;
  note?: string | null;
  wrong: boolean;
}) {
  return (
    <span className={cn("text-caption text-ink-3", wrong && "font-medium text-bad")}>
      {name}
      {required && " *"}
      {mixed && " · differs"}
      {note && ` · ${note}`}
    </span>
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

const LINE = 34; // letters of options that fit beside everything else in one line

/** Whether these fit into one line, beside the class and what can be done with a label. */
export function inLine(shown: readonly Attribute[]): boolean {
  const others = shown.filter((a) => !isFlag(a, false));
  const length = shown
    .flatMap((a) => (isFlag(a, false) ? [a.name] : (a.options?.map((o) => o.name) ?? [])))
    .reduce((sum, name) => sum + name.length + 3, 0);
  return others.length < 2 && length <= (others.length ? LINE : 2 * LINE);
}
