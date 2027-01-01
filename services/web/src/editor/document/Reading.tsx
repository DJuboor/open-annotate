/** What the page says inside a label, for the panel at the right. */

import { useStore } from "zustand";
import { TextButton } from "@/ui";
import { useClasses, useEditor, useSession } from "../context";
import { isBlank } from "../table/grid";
import { inList } from "../table/html";
import type { Label, ObjectClass } from "../types";
import { boundsOf, pageOf } from "./layout";
import { textFieldOf, type Viewer } from "./viewer";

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
  if (text) return inList(text);
  const { x0, y0, x1, y1 } = boundsOf(label)!;
  return `${Math.round(x1 - x0)} × ${Math.round(y1 - y0)}`;
}

export function Reading({
  viewer,
  label,
  onRead,
}: {
  viewer: Viewer;
  label: Label;
  /** Has a model read what is in it. Null without one that can. */
  onRead: (() => void) | null;
}) {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const owner = useClasses().get(label.class_id);
  useStore(viewer.store, (s) => s.drawn); // the words of a page come a moment after it
  const bounds = boundsOf(label);
  if (!bounds) return null;
  const { x0, y0, x1, y1 } = bounds;
  const said = viewer.textIn(label);
  const field = textFieldOf(owner, label);
  const isRead =
    label.kind === "table" ? !isBlank(label.data) : field && label.attributes[field.id];
  return (
    <>
      {field && said && said !== label.attributes[field.id] && (
        <p className="text-caption text-ink-3">
          <span className="line-clamp-3">On the page: {said}</span>
          {!readOnly && (
            <TextButton
              onClick={() =>
                session.update(label.id, { attributes: { ...label.attributes, [field.id]: said } })
              }
            >
              Use this
            </TextButton>
          )}
        </p>
      )}
      {onRead && !readOnly && (
        <TextButton className="text-caption" onClick={onRead}>
          {isRead ? "Read it again" : "Read it"}
        </TextButton>
      )}
      <p className="num text-caption text-ink-3">
        {Math.round(x1 - x0)} × {Math.round(y1 - y0)} pt at {Math.round(x0)}, {Math.round(y0)} on
        page {pageOf(label) + 1}
      </p>
    </>
  );
}
