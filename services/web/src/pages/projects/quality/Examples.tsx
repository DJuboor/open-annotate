/** Items in which two sides differ, as pictures with what each of them said. */
import type { Schemas } from "@/api/client";
import { count, firstName } from "@/lib/format";
import { useProject } from "@/shell/project";
import { Swatch } from "@/ui";
import { compareLink, PictureLink, useColors } from "./shared";
import { type Difference, inObjects, isOnlyValue } from "./words";

export type Example = Schemas["ExampleOut"];

/** What to call a side: the first name of a person, or what the labels are. */
export const sideName = (side: Schemas["SideOut"], nobody: string): string =>
  side.user ? firstName(side.user.name) : nobody;

export function ExampleTile({
  example: e,
  other,
  most = 2,
  aside,
}: {
  example: Example;
  /** What the second side is called when it does not matter which person it was. */
  other?: string;
  most?: number;
  aside?: string;
}) {
  const names: [string, string] = [sideName(e.a, "Somebody"), other ?? sideName(e.b, "Somebody")];
  return (
    <PictureLink task={e.task} to={compareLink(e)} aside={aside}>
      <Differences of={e.differences} names={names} most={most} />
    </PictureLink>
  );
}

export function Differences({
  of,
  names,
  most = 3,
}: {
  of: Difference[];
  names: [string, string];
  /** How many of them to write out. */
  most?: number;
}) {
  const colorOf = useColors();
  const { label_schema: schema } = useProject();
  // The only question of a project is known, and its name below every picture says nothing.
  const isOnly = !schema.classes?.length && schema.questions?.length === 1;
  return (
    <ul className="mt-1 space-y-1 text-ink-2 text-small">
      {of.slice(0, most).map((d) => (
        <li key={`${d.class_id}${d.target ?? ""}`} className="[overflow-wrap:anywhere]">
          {d.is_answer ? (
            <>
              {!isOnly && <span className="text-ink-3">{d.name}</span>}
              <Said name={names[0]} what={d.a} note={d.a_note} />
              <Said name={names[1]} what={d.b} note={d.b_note} />
            </>
          ) : (
            <>
              {colorOf(d.class_id) && (
                <Swatch color={colorOf(d.class_id)!} className="mr-1.5 align-[-1px]" />
              )}
              <span className="text-ink">{d.name}</span>
              {!isOnlyValue(d) && (
                <>
                  : {names[0]} <strong className="num font-semibold text-ink">{d.a_count}</strong>,{" "}
                  {names[1]} <strong className="num font-semibold text-ink">{d.b_count}</strong>
                  {inObjects(d)}
                </>
              )}
              {d.values.map((v, i) => (
                <span key={i} className="block">
                  {v.name && <span className="text-ink-3">{v.name}</span>}
                  <Said name={names[0]} what={v.a} nothing="nothing" />
                  <Said name={names[1]} what={v.b} nothing="nothing" />
                </span>
              ))}
              {!!d.values.length && d.value_count > d.values.length && (
                <span className="text-ink-3">
                  and {count(d.value_count - d.values.length)} more values
                </span>
              )}
            </>
          )}
        </li>
      ))}
      {of.length > most && <li className="text-ink-3">and {of.length - most} more</li>}
    </ul>
  );
}

function Said({
  name,
  what,
  note,
  nothing = "no answer",
}: {
  name: string;
  what: string | null;
  note?: string | null;
  nothing?: string;
}) {
  return (
    <span className="line-clamp-3" title={note ?? undefined}>
      {name}: <bdi className="text-ink">{what ?? nothing}</bdi>
      {note && (
        <span className="text-ink-3">
          {" "}
          “<bdi>{note}</bdi>”
        </span>
      )}
    </span>
  );
}
