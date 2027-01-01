/** The label schema a move makes, to correct names and colors before anything exists. */
import { type ReactNode, useState } from "react";
import type { Schemas } from "@/api/client";
import { count } from "@/lib/format";
import { Checkbox, Input, TextButton } from "@/ui";

export type LabelSchema = Schemas["LabelSchema"];
type Option = Schemas["Option"];

const MOST_ANSWERS = 12; // that are shown at first

const KINDS: Record<string, string> = {
  bbox: "box",
  polygon: "outline",
  polyline: "line",
  keypoints: "points",
  mask: "mask",
  table: "table",
  cuboid: "cuboid",
  span: "text",
  segment: "time",
};
function aboutClass(
  { kinds, moments, within }: Schemas["ObjectClass"],
  classes: readonly Schemas["ObjectClass"][],
): string {
  const upper = classes.find((c) => c.id === within);
  if (upper) return `in ${upper.name}`;
  if (moments) return "moment";
  return kinds.map((k) => KINDS[k] ?? k).join(", ") || "Heading";
}
const TYPES: Record<string, string> = {
  boolean: "yes or no",
  select: "one answer",
  multiselect: "several answers",
  rating: "rating",
  number: "number",
  text: "text",
  ranking: "ranking",
  preference: "which is better",
};

export function SchemaEditor({
  schema,
  counts,
  leftOut,
  onChange,
  onLeaveOut,
}: {
  schema: LabelSchema;
  counts: Map<string, number>;
  leftOut: ReadonlySet<string>;
  onChange: (schema: LabelSchema) => void;
  onLeaveOut: (ids: Set<string>) => void;
}) {
  const { classes = [], questions = [], relations = [] } = schema;
  const keep = (id: string, isKept: boolean) => {
    const next = new Set(leftOut);
    if (isKept) next.delete(id);
    else next.add(id);
    onLeaveOut(next);
  };
  const change = <T extends { id: string }>(all: T[], id: string, to: Partial<T>): T[] =>
    all.map((x) => (x.id === id ? { ...x, ...to } : x));
  const row = (x: {
    id: string;
    name: string;
    about: string;
    color?: string;
    onName: (name: string) => void;
    onColor?: (color: string) => void;
    children?: ReactNode;
  }) => {
    const isKept = !leftOut.has(x.id);
    return (
      <li key={x.id} className="py-1.5">
        <div className="flex items-center gap-3">
          <Checkbox
            checked={isKept}
            onChange={(v) => keep(x.id, v)}
            aria-label={`Take over ${x.name}`}
          />
          {x.color && (
            <input
              type="color"
              value={x.color}
              disabled={!isKept}
              onChange={(e) => x.onColor?.(e.target.value.toUpperCase())}
              aria-label={`Color of ${x.name}`}
              className="size-6 shrink-0 cursor-pointer rounded-xs border-0 bg-transparent p-0 disabled:opacity-40"
            />
          )}
          <Input
            value={x.name}
            disabled={!isKept}
            onChange={(e) => x.onName(e.target.value)}
            aria-label={`Name of ${x.name}`}
            className="h-8 min-w-0 flex-1 text-small"
          />
          <span className="w-28 truncate text-ink-3 text-small max-sm:hidden">{x.about}</span>
          <span className="num w-14 text-right text-ink-2 text-small">
            {count(counts.get(x.id) ?? 0)}
          </span>
        </div>
        {isKept && x.children}
      </li>
    );
  };
  return (
    <div className="space-y-5">
      {classes.length > 0 && (
        <Group name="Classes">
          {classes.map((c) =>
            row({
              id: c.id,
              name: c.name,
              color: c.color,
              about: aboutClass(c, classes),
              onName: (name) => onChange({ ...schema, classes: change(classes, c.id, { name }) }),
              onColor: (color) =>
                onChange({ ...schema, classes: change(classes, c.id, { color }) }),
              children: !!c.attributes?.length && (
                <p className="truncate pl-20 text-caption text-ink-3">
                  with {c.attributes.map((a) => a.name).join(", ")}
                </p>
              ),
            }),
          )}
        </Group>
      )}
      {questions.length > 0 && (
        <Group name="Questions">
          {questions.map((q) =>
            row({
              id: q.id,
              name: q.title,
              about: TYPES[q.type] ?? q.type,
              onName: (title) =>
                onChange({ ...schema, questions: change(questions, q.id, { title }) }),
              children: !!q.options?.length && (
                <Answers
                  options={q.options}
                  onChange={(options) =>
                    onChange({ ...schema, questions: change(questions, q.id, { options }) })
                  }
                />
              ),
            }),
          )}
        </Group>
      )}
      {relations.length > 0 && (
        <Group name="Relations">
          {relations.map((r) =>
            row({
              id: r.id,
              name: r.name,
              about: "between two labels",
              onName: (name) =>
                onChange({ ...schema, relations: change(relations, r.id, { name }) }),
            }),
          )}
        </Group>
      )}
    </div>
  );
}

/** The answers to a question. Files often have numbers for them, which people can give names here. */
function Answers({
  options,
  onChange,
}: {
  options: Option[];
  onChange: (options: Option[]) => void;
}) {
  const [isOpen, setOpen] = useState(false);
  return (
    <div className="mt-1.5 pr-1 pl-8">
      <ul className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
        {(isOpen ? options : options.slice(0, MOST_ANSWERS)).map((option) => (
          <li key={option.id}>
            <Input
              value={option.name}
              onChange={(e) =>
                onChange(
                  options.map((o) => (o.id === option.id ? { ...o, name: e.target.value } : o)),
                )
              }
              aria-label={`Name of the answer ${option.name}`}
              className="h-8 text-small"
            />
          </li>
        ))}
      </ul>
      {!isOpen && options.length > MOST_ANSWERS && (
        <TextButton className="mt-1.5" onClick={() => setOpen(true)}>
          Show all {count(options.length)} answers
        </TextButton>
      )}
    </div>
  );
}

const Group = ({ name, children }: { name: string; children: ReactNode }) => (
  <div>
    <h3 className="text-ink-3 text-small">{name}</h3>
    <ul className="mt-1 max-h-[26rem] divide-y divide-line overflow-auto border-y">{children}</ul>
  </div>
);
