/** What a stretch is called, in words: taken with one key from what was written before, or new. */
import { Pencil } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "@/api/client";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, Input, Kbd, Tooltip } from "@/ui";
import { type Segment, segmentsOf } from "../audio/segments";
import { useEditor, useSession } from "../context";
import type { Label } from "../types";
import { Bar } from "../WorkBar";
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

/** While a stretch gets its name, in place of everything else below the work. It plays on. */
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
    if (name && session.review?.state.editing) session.review.done();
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
  const field = isWriting ? (
    <Input
      autoFocus
      size={small ? "md" : "xs"}
      aria-label="Name of this part"
      placeholder="What happens here"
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
  );
  const taken = offered.map((name, i) => (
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
  ));
  const later = (
    <Button size={small ? "md" : "sm"} variant="ghost" onClick={done} className="shrink-0">
      Later
      {!small && <Kbd keys="escape" />}
    </Button>
  );
  if (small)
    return (
      <div data-naming className="flex h-15 shrink-0 items-center gap-1.5 border-t px-3">
        {field}
        <ul className="flex min-w-0 flex-1 gap-1 overflow-x-auto py-1 pr-6 [mask-image:linear-gradient(to_left,transparent,black_1.5rem)] [scrollbar-width:none]">
          {taken}
        </ul>
        {later}
      </div>
    );
  return (
    <Bar
      label="Name of this part"
      className="max-w-160"
      above={
        taken.length > 0 && (
          <ul data-naming className="flex flex-wrap gap-1">
            {taken}
          </ul>
        )
      }
    >
      {field}
      <span className="min-w-6 flex-1" />
      {later}
    </Bar>
  );
}

/** What a label is called, where a click changes it. */
export function NameLine({ label }: { label: Label }) {
  const plot = usePlot();
  const readOnly = useEditor((s) => s.readOnly);
  if (label.kind !== "segment" || label.data.end_ms === label.data.start_ms) return null;
  const { text } = label.data;
  if (!text && label.class_id !== stepClass(plot)?.id) return null;
  if (readOnly) return text ? <bdi className="mr-2 text-ink">{text}</bdi> : null;
  return (
    <Tooltip content={text ? "Call it something else" : "Say in words what happens here"}>
      <Button
        size="sm"
        variant={text ? "ghost" : "secondary"}
        icon={text ? undefined : Pencil}
        className="max-w-36 px-2 min-[1400px]:max-w-56"
        onClick={() => plot.set({ naming: { id: label.id, writing: true } })}
      >
        {text ? <bdi className="truncate">{text}</bdi> : "Name it"}
      </Button>
    </Tooltip>
  );
}
