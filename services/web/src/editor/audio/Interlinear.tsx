/** The words below their sentence, and below each word its gloss and its sounds. */
import { cn } from "@/lib/cn";
import { clock } from "@/lib/format";
import { Kbd, TextButton } from "@/ui";
import { useClasses, useEditor, useSession } from "../context";
import type { Places } from "./layers";
import type { Segment } from "./segments";
import { Area } from "./TextArea";
import { useTape, useTapeState } from "./useTape";

export function Interlinear({
  upper,
  places,
  readOnly,
}: {
  upper: Segment;
  places: Places;
  readOnly: boolean;
}) {
  const tape = useTape();
  const isChosen = useEditor((s) => s.selected.has(upper.id));
  const lower = tape.layers.below(upper.label.class_id);
  const first = lower.find((c) => !c.moments);
  if (!places.below(upper).length) {
    if (readOnly || !first || !isChosen) return null;
    const isWhole = tape.cutOf(upper.label.class_id) === "whole";
    if (!isWhole && !upper.text.trim()) return null;
    return (
      <p className="flex items-center gap-2 px-1.5 pb-1 text-caption">
        <TextButton onClick={() => tape.makeLower()}>
          {isWhole ? `Write its ${first.name}` : `Make each ${first.name} from the text`}
        </TextButton>
        <span className="pointer-coarse:hidden group-has-[textarea:focus]/row:hidden">
          <Kbd keys="y" />
        </span>
        <span className="hidden group-has-[textarea:focus]/row:inline pointer-coarse:hidden!">
          <Kbd keys="hold+y" />
        </span>
      </p>
    );
  }
  return lower.map(({ id, name }) => {
    const own = places.below(upper, id);
    if (!own.length) return null;
    return (
      <ul key={id} aria-label={name} className="flex flex-wrap items-start gap-x-1 gap-y-2 py-1">
        {own.map((segment) => (
          <Cell key={segment.id} segment={segment} places={places} readOnly={readOnly} />
        ))}
      </ul>
    );
  });
}

function Cell({
  segment,
  places,
  readOnly,
}: {
  segment: Segment;
  places: Places;
  readOnly: boolean;
}) {
  const tape = useTape();
  const session = useSession();
  const { id, text, label, start, end } = segment;
  const owner = useClasses().get(label.class_id);
  const isChosen = useEditor((s) => s.selected.has(id));
  const isHovered = useEditor((s) => s.hovered === id);
  const focus = useTapeState((s) => (s.focus?.id === id ? s.focus : null));
  const lower = tape.layers.below(label.class_id);
  const texts = (owner?.attributes ?? []).filter((a) => a.type === "text");
  const shared = { segment, readOnly, isCell: true, small: true } as const;
  return (
    <li
      data-cell={id}
      onPointerEnter={() => session.hover(id)}
      className={cn(
        "flex min-w-0 max-w-full flex-col rounded-b-md transition-colors duration-150",
        // What has words in it reads like a line, and a word stands over its sounds.
        lower.some((c) => tape.layers.below(c.id).length) ? "items-start" : "items-center",
        isHovered && "bg-hover",
        isChosen && "bg-accent-soft",
      )}
    >
      <span
        aria-hidden
        className="mb-0.5 h-0.5 w-full rounded-full"
        style={{ background: owner?.color }}
      />
      <Area
        {...shared}
        value={text}
        caret={focus}
        faint={false}
        label={`${tape.nameOf(segment)} at ${clock(start, 2)}`}
        placeholder={start === end ? "◆" : "–"}
        onChange={(typed) => tape.setText(segment, typed)}
        onEnter={() => tape.finish()}
      />
      {texts.map((attribute) => {
        const said = label.attributes[attribute.id];
        if (!said && readOnly) return null;
        return (
          <Area
            key={attribute.id}
            {...shared}
            field={attribute.id}
            value={typeof said === "string" ? said : ""}
            faint
            label={`${attribute.name} of “${text}”`}
            placeholder={attribute.name}
            onChange={(typed) =>
              session.update(
                id,
                { attributes: { ...label.attributes, [attribute.id]: typed } },
                `written:${id}:${attribute.id}`,
              )
            }
            // The next gloss, and not the next word: each line is written from left to right.
            onEnter={(area) => {
              const list = area.closest("[data-row]")?.querySelectorAll("textarea") ?? [];
              const same = [...list].filter((a) => a.dataset.field === attribute.id);
              same[same.indexOf(area) + 1]?.focus();
            }}
          />
        );
      })}
      {lower.map((c) => {
        const own = places.below(segment, c.id);
        return (
          own.length > 0 && (
            <ul
              key={c.id}
              aria-label={c.name}
              className="flex max-w-full flex-wrap items-start gap-x-0.5 gap-y-1 pb-0.5"
            >
              {own.map((s) => (
                <Cell key={s.id} segment={s} places={places} readOnly={readOnly} />
              ))}
            </ul>
          )
        );
      })}
    </li>
  );
}
