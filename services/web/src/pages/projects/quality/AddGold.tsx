/** Choosing finished tasks whose final labels are good enough to test people with. */
import { useInfiniteQuery } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { http, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { count, percent, plural, these } from "@/lib/format";
import { type Project, useProject } from "@/shell/project";
import {
  Button,
  Empty,
  ItemName,
  LoadError,
  SearchInput,
  Sheet,
  TextButton,
  Thumb,
  toast,
  toastError,
} from "@/ui";
import { said } from "../../datasets/said";
import { useWords } from "../../datasets/useWords";
import { refreshGold } from "./Gold";
import { PictureSkeletons } from "./shared";

async function page(project_id: string, q: string, after: string | null) {
  const { data } = await http.POST("/projects/{project_id}/tasks/read", {
    params: { path: { project_id } },
    body: { filter: { q: q || null, states: ["done"], is_gold: false }, after, limit: 60 },
  });
  return data!;
}

/** What would become the known answer: how many of which class, and the answers. */
function answerOf({ labels }: Schemas["FullTask"], { label_schema }: Project): string {
  const { things, answers } = said(labels, label_schema);
  const parts = [
    ...things.map((t) => (t.count > 1 ? `${count(t.count)} × ${t.name}` : t.name)),
    ...answers.map((a) => (answers.length > 1 ? `${a.question} ${a.answer}` : a.answer)),
  ];
  return parts.join(", ") || "No labels";
}

export function AddGold({ open, onClose }: { open: boolean; onClose: () => void }) {
  const project = useProject();
  const [q, setQ] = useState("");
  const [words, setWords] = useWords(q, setQ);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const anchor = useRef<number | null>(null);
  const { data, error, refetch, fetchNextPage, hasNextPage, isFetching } = useInfiniteQuery({
    queryKey: ["post", "/projects/{project_id}/tasks/query", project.id, "for gold", q],
    queryFn: ({ pageParam }) => page(project.id, q, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next,
    enabled: open,
    placeholderData: (before) => before,
  });
  const rows = data?.pages.flatMap((p) => p.items) ?? [];
  const close = () => {
    setChosen(new Set());
    setQ("");
    onClose();
  };
  const change = async (ids: string[], method: "PUT" | "DELETE") => {
    try {
      for (const task_id of ids) {
        const params = { path: { task_id } };
        if (method === "PUT") await http.PUT("/tasks/{task_id}/gold", { params, body: {} });
        else await http.DELETE("/tasks/{task_id}/gold", { params });
      }
      return true;
    } catch (problem) {
      toastError(problem);
      return false;
    } finally {
      await refreshGold(); // also what worked before an error
    }
  };
  const use = async () => {
    const ids = [...chosen];
    setBusy(true);
    const done = await change(ids, "PUT");
    setBusy(false);
    if (!done) return;
    close();
    toast(`${plural(ids.length, "gold task")} added`, {
      label: "Undo",
      run: () => void change(ids, "DELETE"),
    });
  };
  /** A click with Shift chooses everything between the last click and this one. */
  const pick = (index: number, isRange: boolean) => {
    const from = isRange && anchor.current !== null ? anchor.current : index;
    const isOn = !chosen.has(rows[index]!.id);
    const next = new Set(chosen);
    for (const t of rows.slice(Math.min(from, index), Math.max(from, index) + 1)) {
      if (isOn) next.add(t.id);
      else next.delete(t.id);
    }
    anchor.current = index;
    setChosen(next);
  };
  const isAll = rows.length > 0 && rows.every((t) => chosen.has(t.id));
  return (
    <Sheet
      open={open}
      onOpenChange={(on) => !on && close()}
      title="Add gold tasks"
      className="w-[min(46rem,100vw)] [&>div:last-child]:p-0"
    >
      <div className="flex h-full flex-col">
        <div className="space-y-3 px-5 pb-4">
          <p className="max-w-[66ch] text-pretty text-body text-ink-2">
            Choose finished tasks that are surely right. Their final labels become the known answer.
            They leave the progress and the export, and people get them as a check without being
            told.
          </p>
          <div className="flex items-center gap-3">
            <SearchInput
              autoFocus
              value={words}
              onChange={setWords}
              placeholder="Find a finished task"
              className="min-w-0 flex-1"
            />
            {rows.length > 0 && (
              <TextButton
                className="text-small"
                onClick={() => setChosen(isAll ? new Set() : new Set(rows.map((t) => t.id)))}
              >
                {isAll ? "Choose none" : `Choose ${these(rows.length)}`}
              </TextButton>
            )}
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-5 pb-5">
          {error ? (
            <LoadError error={error} retry={refetch} />
          ) : data && !rows.length ? (
            <Empty title={q ? `No finished task contains “${q}”` : "No task is finished yet"}>
              {!q && "Gold tasks are made from tasks that have final labels."}
            </Empty>
          ) : (
            <ul className="grid grid-cols-2 gap-x-3.5 gap-y-5 pt-1 sm:grid-cols-4">
              {!data && <PictureSkeletons n={12} />}
              {rows.map((t, i) => {
                const isOn = chosen.has(t.id);
                return (
                  <li key={t.id} className="min-w-0">
                    <button
                      type="button"
                      aria-pressed={isOn}
                      onClick={(e) => pick(i, e.shiftKey)}
                      className="group relative block w-full select-none rounded-md text-left"
                    >
                      <Thumb
                        item={{ ...t, modality: project.modality }}
                        className={cn(
                          "aspect-[4/3] w-full rounded-md group-hover:brightness-95",
                          isOn && "outline-3 outline-accent outline-offset-1",
                        )}
                      />
                      {isOn && (
                        <span className="absolute top-2 right-2 grid size-6 place-items-center rounded-full bg-accent text-on-accent">
                          <Check className="size-4" strokeWidth={2.6} aria-hidden />
                        </span>
                      )}
                      <ItemName name={t.item_key} className="mt-2 font-[560] text-small" />
                      <span className="line-clamp-2 text-small" title={answerOf(t, project)}>
                        {answerOf(t, project)}
                      </span>
                      <span className="num block text-caption text-ink-3">
                        {t.agreement !== null && `People agreed ${percent(t.agreement)}`}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {hasNextPage && <More onSeen={() => !isFetching && void fetchNextPage()} />}
        </div>
        <div className="flex justify-end gap-2 border-t p-4 max-sm:[&>button]:flex-1">
          <Button onClick={close}>Cancel</Button>
          <Button
            variant="primary"
            disabled={!chosen.size}
            loading={busy}
            onClick={() => void use()}
          >
            {chosen.size ? `Use ${plural(chosen.size, "task")} as gold` : "Use as gold"}
          </Button>
        </div>
      </div>
    </Sheet>
  );
}

/** Loads the next pictures shortly before somebody gets there. */
function More({ onSeen }: { onSeen: () => void }) {
  const end = useRef<HTMLDivElement>(null);
  const latest = useRef(onSeen);
  latest.current = onSeen;
  useEffect(() => {
    const watch = new IntersectionObserver(([e]) => e?.isIntersecting && latest.current(), {
      rootMargin: "600px",
    });
    if (end.current) watch.observe(end.current);
    return () => watch.disconnect();
  });
  return <div ref={end} className="h-8" />;
}
