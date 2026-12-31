/** A label schema to read: all of its classes, questions and relations in short. */
import { plural } from "@/lib/format";
import { markable } from "@/lib/labels";
import { ClassName } from "@/ui";
import { complete, type LabelSchema, treeOf } from "./edits";
import { whenOf } from "./fields";
import { TYPES } from "./questions";

/** Such as "12 classes, 3 questions". */
export function sizeOf(schema: LabelSchema): string {
  const { classes, questions, relations } = complete(schema);
  const marks = markable(schema).length;
  const points = classes.reduce((sum, c) => sum + (c.skeleton?.points.length ?? 0), 0);
  const parts = [
    marks && plural(marks, "class", "classes"),
    points && plural(points, "point"),
    questions.length && plural(questions.length, "question"),
    relations.length && plural(relations.length, "relation"),
  ];
  return parts.filter(Boolean).join(", ") || "Empty";
}

export function Contents({ schema }: { schema: LabelSchema }) {
  const { classes, questions, relations } = complete(schema);
  const nameOf = (id: string) => classes.find((c) => c.id === id)?.name ?? id;
  const ends = (ids: string[] | undefined) => ids?.map(nameOf).join(" or ") || "anything";
  return (
    <div className="space-y-6 text-small">
      {classes.length > 0 && (
        <section>
          <h3 className="mb-2 font-[620]">Classes</h3>
          <ul className="columns-2xs gap-8">
            {treeOf(classes).map(({ item: c, depth }) => {
              const more = [
                c.skeleton && plural(c.skeleton.points.length, "point"),
                ...(c.attributes ?? []).map((a) => a.name),
              ].filter(Boolean);
              return (
                <li
                  key={c.id}
                  className="break-inside-avoid py-0.5"
                  style={{ paddingLeft: depth * 14 }}
                >
                  {c.kinds.length ? (
                    <ClassName name={c.name} color={c.color} />
                  ) : (
                    <span className="font-[580]">{c.name}</span>
                  )}
                  {more.length > 0 && (
                    <span className="block pl-4.5 text-ink-3">{more.join(", ")}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {questions.length > 0 && (
        <section>
          <h3 className="mb-2 font-[620]">Questions</h3>
          <ul className="space-y-1.5">
            {questions.map((q) => (
              <li key={q.id}>
                {q.title}
                <span className="block text-ink-3">
                  {[
                    q.group,
                    q.options?.length
                      ? q.options.map((o) => o.name).join(", ")
                      : TYPES[q.type].name,
                    q.weight != null && plural(q.weight, "point"),
                    q.show_if && whenOf(q.show_if, questions),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {relations.length > 0 && (
        <section>
          <h3 className="mb-2 font-[620]">Relations</h3>
          <ul className="space-y-1">
            {relations.map((r) => (
              <li key={r.id}>
                {r.name}{" "}
                <span className="text-ink-3">
                  from {ends(r.source)} to {ends(r.target)}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
