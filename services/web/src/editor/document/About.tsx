/** What a document says about a label: its words, and what it is linked to on other pages. */
import { ArrowDown, ArrowUp } from "lucide-react";
import { useMemo } from "react";
import { useStore } from "zustand";
import { Button, TextButton } from "@/ui";
import { useClasses, useEditor, useNumbers, useSession } from "../context";
import { thingsIn } from "../same";
import { inList } from "../table/html";
import type { Label, ObjectClass } from "../types";
import { boundsOf, pageOf } from "./layout";
import { textFieldOf, type Viewer } from "./viewer";

const LISTED = 4; // links; the list at the right has all of them

/**
 * What tells one label from another in the list: what is stored as its text, or in its cells.
 * Without a field for that, it is what the page says there, or else its size.
 */
export function describe(viewer: Viewer, label: Label, owner: ObjectClass | undefined): string {
  const field = textFieldOf(owner, label);
  const cells = label.kind === "table" ? label.data.cells.flatMap((c) => c.text || []) : [];
  const text = cells.length
    ? cells.join(" ")
    : field
      ? (label.attributes[field.id] as string | undefined) || "No text"
      : viewer.textIn(label);
  return text ? inList(text) : sizeOf(label);
}

function sizeOf(label: Label): string {
  const { x0, y0, x1, y1 } = boundsOf(label)!;
  return `${Math.round(x1 - x0)} × ${Math.round(y1 - y0)}`;
}

/** How large it is, and where. */
export function placeOf(label: Label): string {
  const { x0, y0 } = boundsOf(label)!;
  return `${sizeOf(label)} pt at ${Math.round(x0)}, ${Math.round(y0)} on page ${pageOf(label) + 1}`;
}

/** The same words, where a line of the page may break one of them. */
const isSame = (a: string, b: string) =>
  [a, b].map((text) => text.replace(/-\s+|\s+/g, "")).every((text, _, all) => text === all[0]);

/** What the page says there, where that is not what is written about the label. */
export function PageSays({ viewer, label }: { viewer: Viewer; label: Label }) {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const field = textFieldOf(useClasses().get(label.class_id), label);
  useStore(viewer.store, (s) => s.drawn); // the words of a page come a moment after it
  const said = viewer.textIn(label);
  if (readOnly || !field || !said || isSame(said, String(label.attributes[field.id] ?? "")))
    return null;
  return (
    <p className="flex w-0 min-w-full items-baseline gap-2 px-0.5 text-caption text-ink-2">
      <span className="min-w-0 truncate" title={said}>
        On the page: {said}
      </span>
      <TextButton
        className="shrink-0"
        onMouseDown={(e) => e.preventDefault()} // the caret stays in the field
        onClick={() =>
          session.update(label.id, { attributes: { ...label.attributes, [field.id]: said } })
        }
      >
        Use this
      </TextButton>
    </p>
  );
}

/** Where the links of a label lead, when their other end is on another page. */
export function OnOtherPages({ viewer, label }: { viewer: Viewer; label: Label }) {
  const labels = useEditor((s) => s.labels);
  const schema = useEditor((s) => s.workspace.label_schema);
  const classes = useClasses();
  const numbers = useNumbers();
  const ways = useMemo(() => {
    const ids = thingsIn(labels, schema).get(label.id)?.ids ?? [label.id];
    const names = new Map(
      schema.relations?.flatMap((r) =>
        (r.means ?? "link") === "link" ? [[r.id, r.name] as const] : [],
      ),
    );
    return [...labels.values()].flatMap((link) => {
      if (link.kind !== "relation") return [];
      const relation = names.get(link.class_id);
      const { source, target } = link.data;
      const other = labels.get(ids.includes(source) ? target : ids.includes(target) ? source : "");
      if (!relation || !other || pageOf(other) === pageOf(label)) return [];
      return [{ id: link.id, relation, other }];
    });
  }, [labels, schema, label]);
  if (!ways.length) return null;
  return (
    <ul className="-mx-1 flex flex-wrap items-center gap-1">
      {ways.slice(0, LISTED).map(({ id, relation, other }) => (
        <li key={id}>
          <Button
            size="xs"
            variant="ghost"
            icon={pageOf(other) > pageOf(label) ? ArrowDown : ArrowUp}
            onClick={() => viewer.open(other)}
          >
            <span className="font-normal text-ink-2">{relation}</span>
            {classes.get(other.class_id)?.name} {numbers.get(other.id)}
            <span className="num font-normal text-ink-3">page {pageOf(other) + 1}</span>
          </Button>
        </li>
      ))}
      {ways.length > LISTED && (
        <li className="px-1 text-caption text-ink-3">and {ways.length - LISTED} more</li>
      )}
    </ul>
  );
}
