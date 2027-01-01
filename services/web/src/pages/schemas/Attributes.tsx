/** Attributes of a class, or those that several classes share: "occluded", "color: red, green". */
import { ChevronRight, X } from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { secondText, wordsField } from "@/lib/labels";
import { Checkbox, Field, IconButton, Input, Select, TextButton, toast } from "@/ui";
import { AddLine, FormPart, useDesigner, useProblem } from "./designer";
import { publishedBelow, useDraft, useDraftState } from "./draft";
import {
  type Attribute,
  idFor,
  moveBefore,
  moveValues,
  type ObjectClass,
  readField,
  settleIds,
} from "./edits";
import { OptionList, ShownWhen, whenOf } from "./fields";
import { same } from "./merge";
import { Grip, type Order, orderLook, useOrder } from "./order";

const SECOND = "As written"; // what a second text is called at first

type AttributeType = Attribute["type"];
const TYPES: { value: AttributeType; label: string }[] = [
  { value: "boolean", label: "Yes or no" },
  { value: "select", label: "One of" },
  { value: "multiselect", label: "Several of" },
  { value: "number", label: "Number" },
  { value: "text", label: "Text" },
];

/** What every one of these classes has in the same form. */
function shared(classes: ObjectClass[]): { common: Attribute[]; rest: number } {
  const common = (classes[0]?.attributes ?? []).filter((a) =>
    classes.every((c) => c.attributes?.some((b) => same(a, b))),
  );
  const ids = new Set(classes.flatMap((c) => c.attributes?.map((a) => a.id) ?? []));
  return { common, rest: ids.size - common.length };
}

export function Attributes({ classes, at }: { classes: ObjectClass[]; at?: string }) {
  const draft = useDraft();
  const { modality } = useDesigner();
  const [open, setOpen] = useState<string | null>(null);
  const { common, rest } = shared(classes);
  const ids = new Set(classes.map((c) => c.id));
  const list = (edit: (attributes: Attribute[]) => Attribute[], key?: string) =>
    draft.update(
      "classes",
      ids,
      (c) => ({
        ...(c as ObjectClass),
        attributes: edit((c as ObjectClass).attributes ?? []),
      }),
      key,
    );
  const move = (from: number, to: number) => {
    const before = common.filter((_, i) => i !== from)[to];
    list((all) => moveBefore(all, new Set([common[from]!.id]), before?.id ?? null));
  };
  const order = useOrder(move);
  const newId = (name: string) =>
    idFor(name, new Set(classes.flatMap((c) => c.attributes?.map((a) => a.id) ?? [])));
  const remove = (a: Attribute) => {
    list((all) =>
      all
        .filter((b) => b.id !== a.id)
        .map((b) => (b.show_if?.field === a.id ? { ...b, show_if: null } : b)),
    );
    toast(`Removed “${a.name}”`, draft.undoLast);
  };
  const isSaid =
    (modality === "audio" || modality === "video") &&
    classes.every((c) => c.kinds.includes("segment"));
  const second = secondText(common);
  const add = (line: string) => {
    const { name, type, options } = readField(line);
    const id = newId(name);
    // A scale is a number here, because attributes have no ratings.
    const kind = (type === "rating" ? "number" : type) as AttributeType;
    const made: Attribute = { id, name, type: kind, options: options ?? [], required: false };
    list((attributes) => [...attributes, made]);
  };

  return (
    <FormPart title="Attributes" note={common.length === 0 && "What people say about each one"}>
      {common.length > 0 && (
        <ul className="mb-2">
          {common.map((a, i) => (
            <AttributeRow
              key={i}
              attribute={a}
              others={common.filter((b) => b.id !== a.id)}
              at={at && `${at}.attributes.${i}`}
              owner={classes.length === 1 ? classes[0]!.id : null}
              video={modality === "video"}
              open={open === a.id || draft.readOnly}
              onOpen={() => setOpen(open === a.id ? null : a.id)}
              onMove={(by) => common[i + by] && move(i, i + by)}
              order={order}
              place={i}
              count={common.length}
              holdsWords={
                modality === "document" &&
                classes.every((c) => wordsField(c.attributes)?.id === a.id)
              }
              isSecond={isSaid && second?.id === a.id}
              onChange={(next, key, moved) =>
                list((all) => {
                  const changed = all.map((b) => (b.id === a.id ? next : b));
                  return moved ? moveValues(changed, a.id, moved) : changed;
                }, key)
              }
              onSettle={() => {
                const published = new Set(
                  classes.flatMap((c) => [...publishedBelow(draft.published, c.id)]),
                );
                const { moved } = settleIds(common, published);
                const to = moved.get(a.id);
                if (!to) return;
                list((all) => settleIds(all, published).list, `attribute:${a.id}`);
                setOpen((now) => (now === a.id ? to : now));
              }}
              onRemove={() => remove(a)}
            />
          ))}
        </ul>
      )}
      <AddLine
        data-add-attribute
        aria-label="Add an attribute"
        placeholder="Add an attribute, or “Color: red, green, blue”"
        onAdd={add}
      />
      {isSaid && (
        <div className="mt-2.5">
          <Checkbox
            hint="It stands below the first, such as “66” for “sixty six”. Exports have both."
            checked={!!second}
            onChange={(on) => {
              if (second) return remove(second);
              const made: Attribute = {
                id: newId(SECOND),
                name: SECOND,
                type: "text",
                second_text: on,
              };
              list((attributes) => [...attributes, made]);
            }}
          >
            <span className="text-small">Write each transcript in a second way too</span>
          </Checkbox>
        </div>
      )}
      {classes.length > 1 && (
        <p className="mt-2 text-ink-3 text-small">
          {rest > 0
            ? `${plural(rest, "attribute")} not shown, because ${rest === 1 ? "it differs" : "they differ"} between these classes.`
            : `Goes to all of them.`}
        </p>
      )}
    </FormPart>
  );
}

function AttributeRow({
  attribute: a,
  others,
  at,
  owner,
  video,
  open,
  onOpen,
  onMove,
  order,
  place,
  count,
  holdsWords,
  isSecond,
  onChange,
  onSettle,
  onRemove,
}: {
  attribute: Attribute;
  others: Attribute[];
  /** Where it is in the schema, when it is that of one class. */
  at?: string;
  owner: string | null;
  video: boolean;
  open: boolean;
  onOpen: () => void;
  onMove: (by: 1 | -1) => void;
  order: Order;
  place: number;
  count: number;
  /** It is filled in with the words in a box on a page. */
  holdsWords: boolean;
  /** It is what somebody says in another way, and stands below the transcript. */
  isSecond: boolean;
  onChange: (next: Attribute, key?: string, moved?: Map<string, string>) => void;
  onSettle: () => void;
  onRemove: () => void;
}) {
  const draft = useDraft();
  const problem = useProblem(at ?? "-", true);
  const [nameWrong, idWrong] = [useProblem(`${at}.name`), useProblem(`${at}.id`)];
  const problems = {
    name: nameWrong ?? idWrong,
    options: useDraftState(
      (s) => s.problems.find((p) => p.path.startsWith(`${at}.options`))?.message,
    ),
    when: useDraftState((s) => s.problems.find((p) => p.path.startsWith(`${at}.show_if`))?.message),
    first: useProblem(`${at}.default`),
  };
  const options = a.options ?? [];
  const words = [
    a.type === "select" || a.type === "multiselect"
      ? options.map((o) => o.name).join(", ") || "No options yet"
      : TYPES.find((t) => t.value === a.type)?.label,
    holdsWords && !open && "filled in with the words in the box",
    isSecond && "below the transcript",
    a.required && "required",
    a.show_if && whenOf(a.show_if, others),
  ].filter(Boolean);
  return (
    <li
      className={cn(
        "group/item rounded-sm",
        open && "my-1 bg-pressed/50",
        orderLook(order, place, count),
      )}
    >
      <div className="flex items-center gap-1 pr-1.5">
        <Grip order={order} index={place} />
        <button
          type="button"
          aria-expanded={open}
          onClick={onOpen}
          onKeyDown={(e) => {
            const step = { ArrowDown: 1, ArrowUp: -1 }[e.key] as 1 | -1 | undefined;
            if (!step || !e.altKey) return;
            e.preventDefault();
            onMove(step);
          }}
          className="in-[fieldset:disabled]:pl-2 flex min-h-9 min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left text-small pointer-coarse:min-h-11"
        >
          <ChevronRight
            aria-hidden
            className={cn("size-3.5 shrink-0 text-ink-3 transition-transform", open && "rotate-90")}
          />
          <span className="shrink-0 font-medium">{a.name || "Without a name"}</span>
          <span className="min-w-0 truncate text-ink-3">{words.join(" · ")}</span>
        </button>
        <IconButton
          icon={X}
          size="xs"
          label={`Remove ${a.name}`}
          onClick={onRemove}
          className="in-[fieldset:disabled]:hidden opacity-0 focus-visible:opacity-100 group-hover/item:opacity-100 pointer-coarse:opacity-100"
        />
      </div>
      {!open && problem && <p className="px-5 pb-1.5 text-bad text-small">{problem}</p>}
      {open && (
        <div className="space-y-3.5 px-3 pt-1 pb-4">
          <div className="grid grid-cols-[1fr_8.5rem] gap-2">
            <Field label="Name" error={problems.name}>
              <Input
                size="sm"
                value={a.name}
                onChange={(e) => onChange({ ...a, name: e.target.value }, `attribute:${a.id}`)}
                onBlur={onSettle}
              />
            </Field>
            <Field label="Answer">
              <Select
                size="sm"
                value={a.type}
                onChange={(type) => onChange({ ...a, type, default: null, second_text: false })}
                options={TYPES}
              />
            </Field>
          </div>
          {holdsWords && (
            <p className="text-ink-2 text-small">Filled in with the words in the box.</p>
          )}
          {(a.type === "select" || a.type === "multiselect") && (
            <OptionList
              label={`Answer of ${a.name}`}
              several={a.type === "multiselect"}
              options={options}
              published={owner ? publishedBelow(draft.published, `${owner}/${a.id}`) : new Set()}
              problem={problems.options}
              onChange={(next, moved) => {
                const first = moved?.get(a.default as string) ?? a.default;
                onChange({ ...a, options: next, default: first }, `options:${a.id}`, moved);
              }}
            />
          )}
          <div className="space-y-1.5">
            <Checkbox
              checked={a.required ?? false}
              onChange={(required) => onChange({ ...a, required })}
            >
              <span className="text-small">Has to be filled in</span>
            </Checkbox>
            {(video || a.per_frame) && (
              <Checkbox
                checked={a.per_frame ?? false}
                onChange={(per_frame) => onChange({ ...a, per_frame })}
              >
                <span className="text-small">Can change during a video</span>
              </Checkbox>
            )}
          </div>
          {(a.type === "boolean" || (a.type === "select" && options.length > 0)) && (
            <Field label="Filled in at first" error={problems.first}>
              <Select
                size="sm"
                value={a.default == null ? "none" : String(a.default)}
                onChange={(v) =>
                  onChange({
                    ...a,
                    default: v === "none" ? null : a.type === "boolean" ? v === "true" : v,
                  })
                }
                options={[
                  { value: "none", label: "Nothing" },
                  ...(a.type === "boolean"
                    ? [
                        { value: "true", label: "Yes" },
                        { value: "false", label: "No" },
                      ]
                    : options.map((o) => ({ value: o.id, label: o.name || "Without a name" }))),
                ]}
              />
            </Field>
          )}
          {(others.length > 0 || a.show_if) && (
            <Field label="Shown">
              <ShownWhen
                value={a.show_if}
                others={others}
                problem={problems.when}
                onChange={(show_if) => onChange({ ...a, show_if })}
              />
            </Field>
          )}
          <TextButton className="in-[fieldset:disabled]:hidden text-small" onClick={onOpen}>
            Done
          </TextButton>
        </div>
      )}
    </li>
  );
}
