/** What is selected: its class, its attributes, and where it came from. */
import { Check, Trash2, TriangleAlert } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { percent, plural } from "@/lib/format";
import { Badge, Button, Combobox, IconButton, Kbd, Swatch } from "@/ui";
import { useClasses, useEditor, useOutdated, useSession } from "../context";
import { needsSpeaker } from "../required";
import { isSuggestion, type Label, type ObjectClass } from "../types";
import { type AttributeStore, Attributes, useChosen } from "./Attributes";
import { PanelSection } from "./Section";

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
