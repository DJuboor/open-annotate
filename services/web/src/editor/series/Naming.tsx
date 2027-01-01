/** What a stretch is called, in words: taken with one key from what was written before, or new. */
import { Pencil } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "@/api/client";
import { cn } from "@/lib/cn";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, Input, Kbd } from "@/ui";
import { type Segment, segmentsOf } from "../audio/segments";
import { useEditor, useSession } from "../context";
import { isSuggestion, type Label } from "../types";
import { stepClass } from "./cut";
import { usePlot, usePlotState } from "./usePlot";

const KEYS = 9;
const MOST = 200; // characters

/**
 * The names in this project for a class, most used first. Those that are new here come after them, so
 * that a name keeps its number while somebody works on a recording.
 */
function useNames(classId: string | undefined): string[] {
  const { id } = useEditor((s) => s.workspace.task);
  const { data } = api.useQuery(
    "get",
    "/tasks/{task_id}/names",
    { params: { path: { task_id: id } } },
    { staleTime: Number.POSITIVE_INFINITY, gcTime: 0 },
  );
  const labels = useEditor((s) => s.labels);
  const [fresh, setFresh] = useState<readonly string[]>([]);
  const before = useMemo(
    () => (data ?? []).filter((n) => n.class_id === classId).map((n) => n.text),
    [data, classId],
  );
  useEffect(() => {
    const here = segmentsOf(labels).filter((s) => s.label.class_id === classId && s.text);
    const more = here.map((s) => s.text).filter((t) => !fresh.includes(t));
    if (more.length) setFresh([...fresh, ...new Set(more)]);
  }, [labels, classId, fresh]);
  return useMemo(() => [...new Set([...before, ...fresh])], [before, fresh]);
}

function useNamed(): Segment | undefined {
  const naming = usePlotState((s) => s.naming);
  const labels = useEditor((s) => s.labels);
  return naming ? segmentsOf(labels).find((s) => s.id === naming.id) : undefined;
}

/** In place of the buttons for marking, while a stretch gets its name. The recording plays on. */
export function NameBar({ small = false }: { small?: boolean }) {
  const plot = usePlot();
  const session = useSession();
  const segment = useNamed();
  const isWriting = usePlotState((s) => !!s.naming?.writing);
  const names = useNames(segment?.label.class_id);
  const [text, setText] = useState("");
  const [at, setAt] = useState(-1); // the name that the arrows are on; before the first: what is written
  const wanted = text.trim().toLowerCase();
  const offered =
    isWriting && wanted ? names.filter((n) => n.toLowerCase().includes(wanted)) : names;

  const done = () => {
    plot.set({ naming: null });
    setText("");
    setAt(-1);
  };
  const take = (name: string) => {
    const label = segment?.label;
    if (label && name) session.update(label.id, { data: { ...label.data, text: name } });
    done();
  };
  const write = () => {
    setText(segment?.text ?? "");
    plot.set({ naming: { id: segment!.id, writing: true } });
  };
  // Somebody who selects something else is done with this one.
  const isSelected = useEditor((s) => !!segment && s.selected.has(segment.id));
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when it is left
  useEffect(() => {
    if (!isSelected) done();
  }, [isSelected]);

  useShortcuts(
    [
      ...names.slice(0, KEYS).map((name, i) => ({ keys: String(i + 1), run: () => take(name) })),
      { keys: "enter", run: write },
      { keys: "escape", run: done },
    ],
    !!segment && !isWriting,
    true,
  );
  if (!segment) return null;
  return (
    <div
      data-naming
      className={cn(
        "flex shrink-0 items-center gap-1.5 border-t bg-accent-soft px-3",
        small ? "h-15" : "h-13",
      )}
    >
      {isWriting ? (
        <Input
          autoFocus
          aria-label="Name of this part"
          placeholder="What happens here, in a few words"
          maxLength={MOST}
          value={text}
          className="w-72 shrink-0 max-md:w-44"
          onChange={(event) => {
            setText(event.target.value);
            setAt(-1);
          }}
          onKeyDown={(event) => {
            const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
            if (step) setAt(Math.max(-1, Math.min(offered.length - 1, at + step)));
            else if (event.key === "Enter") take(offered[at] ?? text.trim());
            else if (event.key === "Escape") done();
            else return;
            event.preventDefault();
            event.stopPropagation();
          }}
        />
      ) : (
        <Button size={small ? "md" : "sm"} icon={Pencil} onClick={write} className="shrink-0">
          {segment.text ? "Rename" : "Write a name"}
          {!small && <Kbd keys="enter" />}
        </Button>
      )}
      <ul className="flex min-w-0 flex-1 gap-1 overflow-x-auto py-1 pr-6 [mask-image:linear-gradient(to_left,transparent,black_1.5rem)] [scrollbar-width:none]">
        {offered.map((name, i) => (
          <li key={name} className="shrink-0">
            <Button
              size={small ? "md" : "sm"}
              variant={i === at ? "secondary" : "ghost"}
              onClick={() => take(name)}
              className="max-w-60"
            >
              {!small && !isWriting && i < KEYS && <Kbd keys={String(i + 1)} />}
              <bdi className="truncate">{name}</bdi>
            </Button>
          </li>
        ))}
      </ul>
      <Button size={small ? "md" : "sm"} variant="ghost" onClick={done} className="shrink-0">
        Later
      </Button>
    </div>
  );
}

/** Opens the names for the stretch that is selected. */
export function NameKey() {
  const plot = usePlot();
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const nameable = () => {
    const [one, more] = plot.selected;
    const isStep = one && !more && one.label.class_id === stepClass(plot)?.id;
    return isStep && !isSuggestion(one.label) ? one : null;
  };
  useShortcuts(
    [
      {
        keys: "enter",
        label: "Name the selected part in words",
        group: "Marking",
        when: () => !!nameable(),
        run: () => plot.set({ naming: { id: nameable()!.id, writing: false } }),
      },
    ],
    !readOnly && !session.state.readOnly && !!stepClass(plot) && !plot.inParts,
  );
  return null;
}

/** The name of a label in the panel, where a click changes it. */
export function NameLine({ label }: { label: Label }) {
  const plot = usePlot();
  const readOnly = useEditor((s) => s.readOnly);
  if (label.kind !== "segment" || label.data.end_ms === label.data.start_ms) return null;
  const { text } = label.data;
  if (!text && label.class_id !== stepClass(plot)?.id) return null;
  if (readOnly) return <p className="break-words">{text}</p>;
  return (
    <Button
      size="sm"
      variant={text ? "ghost" : "secondary"}
      icon={Pencil}
      className="h-auto min-h-7 max-w-full whitespace-normal py-1 text-left pointer-coarse:min-h-11"
      onClick={() => plot.set({ naming: { id: label.id, writing: true } })}
    >
      {text || "Name it in words"}
    </Button>
  );
}
