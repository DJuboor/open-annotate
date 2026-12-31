/** What a model said, one item after another and as large as the window allows. */
import {
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  CircleGauge,
  CircleX,
  SquareArrowOutUpRight,
} from "lucide-react";
import { useEffect, useRef } from "react";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { useCanInProject, useProject } from "@/shell/project";
import {
  Button,
  ButtonLink,
  Empty,
  IconButton,
  ItemName,
  LoadError,
  Page,
  Segmented,
  Skeleton,
  Swatch,
  Thumb,
  Waiting,
} from "@/ui";
import { Preview } from "../../datasets/preview/Preview";
import { useTasks } from "../tasks/data";
import { answerText, summarize } from "../tasks/words";
import { type FirstPass, hasObjects, runOf, sure } from "./words";

type Row = Schemas["TaskRow"];
type LabelSet = Schemas["LabelSet"];

export function Look({ origin, found }: { origin: string; found: FirstPass | undefined }) {
  const project = useProject();
  const { one, set, closePanel } = useAddress();
  const wanted = one("look");
  const marks = hasObjects(project);
  const show = !marks && (wanted === "right" || wanted === "wrong") ? wanted : "all";
  const everything = useTasks(project.id, { origin });
  const examples = found?.examples ?? [];
  const compared = (isRight: boolean): Row[] =>
    examples.filter((e) => e.is_right === isRight).map((e) => e.task);
  const rows =
    show === "all"
      ? (everything.data?.pages.flatMap((p) => p.items) ?? [])
      : compared(show === "right");
  const total = show === "all" ? Math.max(found?.suggested ?? 0, rows.length) : rows.length;
  const at = Math.max(
    rows.findIndex((r) => r.id === one("at")),
    0,
  );
  const task = rows[at];
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = everything;
  useEffect(() => {
    if (show === "all" && at > rows.length - 10 && hasNextPage && !isFetchingNextPage)
      void fetchNextPage();
  }, [show, at, rows.length, hasNextPage, isFetchingNextPage, fetchNextPage]);

  const go = (by: number) => {
    const next = rows[at + by];
    if (next) set({ at: next.id });
  };
  const close = () => closePanel({ look: null, at: null });
  useShortcuts([
    {
      keys: ["arrowright", "j"],
      label: "Next item",
      group: "Answers",
      repeat: true,
      run: () => go(1),
    },
    {
      keys: ["arrowleft", "k"],
      label: "Previous item",
      group: "Answers",
      repeat: true,
      run: () => go(-1),
    },
    { keys: "escape", label: "Back to the model", group: "Answers", run: close },
  ]);

  return (
    <Page title={`What ${runOf(origin).name} said`} width="fluid">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Button size="sm" variant="ghost" icon={ChevronLeft} className="-ml-3" onClick={close}>
          Models
        </Button>
        <h2 className="min-w-0 flex-1 truncate font-[620] text-heading max-sm:hidden">
          What {runOf(origin).name} said
        </h2>
        {marks && found && <HowGood found={found} size="sm" />}
        {!marks && examples.length > 0 && (
          <Segmented
            aria-label="Which answers"
            value={show}
            onChange={(v) => set({ look: v, at: null })}
            options={[
              { value: "all", label: "All" },
              { value: "wrong", label: `Wrong (${count(compared(false).length)})` },
              { value: "right", label: `Right (${count(compared(true).length)})` },
            ]}
          />
        )}
      </div>
      {everything.error && show === "all" ? (
        <LoadError error={everything.error} retry={everything.refetch} />
      ) : task ? (
        <>
          <One
            key={task.id}
            task={task}
            origin={origin}
            place={`${count(at + 1)} of ${count(total)}`}
            onMove={go}
            isFirst={at === 0}
            isLast={at === rows.length - 1}
          />
          <Strip rows={rows} at={at} onOpen={(id) => set({ at: id })} />
        </>
      ) : (show === "all" ? everything.isPending : !found) ? (
        <Waiting>
          <Skeleton className="mt-5 h-[60vh] w-full rounded-lg" />
        </Waiting>
      ) : (
        <Empty title="There is nothing to look at here">
          {show === "wrong"
            ? "Nothing that was compared so far was wrong."
            : "The model has not answered anything yet."}
        </Empty>
      )}
    </Page>
  );
}

/** What it marked is right or wrong box by box. That is counted on the page for quality. */
export function HowGood({ found, ...rest }: { found: FirstPass; size?: "sm"; className?: string }) {
  const project = useProject();
  const maySeeQuality = useCanInProject("analytics.read");
  if (!maySeeQuality || !found.compared) return null;
  return (
    <ButtonLink
      icon={CircleGauge}
      to={`/projects/${project.id}/quality/model?origin=${encodeURIComponent(found.origin)}`}
      {...rest}
    >
      See how good its labels are
    </ButtonLink>
  );
}

function One({
  task,
  origin,
  place,
  onMove,
  isFirst,
  isLast,
}: {
  task: Row;
  origin: string;
  place: string;
  onMove: (by: number) => void;
  isFirst: boolean;
  isLast: boolean;
}) {
  const { data, error, refetch } = api.useQuery("get", "/tasks/{task_id}", {
    params: { path: { task_id: task.id } },
  });
  const project = useProject();
  const said = data?.others.findLast((s) => s.origin === origin && s.stage === "suggest");
  const people = data?.others.find((s) => s.is_final && s.user);
  return (
    <div className="mt-4 grid gap-x-8 gap-y-5 lg:grid-cols-[minmax(0,1fr)_21rem]">
      {data ? (
        <div className="relative h-[calc(100dvh-19rem)] min-h-72 overflow-auto rounded-lg border bg-stage max-lg:h-[40dvh]">
          <Preview
            item={data.item}
            drawn={{ labels: said?.annotations ?? [], schema: project.label_schema }}
          />
        </div>
      ) : (
        <Thumb
          item={{ ...task, modality: project.modality }}
          className="h-[calc(100dvh-19rem)] min-h-72 rounded-lg max-lg:h-[40dvh] [&_img]:object-contain"
        />
      )}
      <div className="flex min-w-0 flex-col">
        <div className="flex items-center gap-2">
          <p className="num flex min-w-0 flex-1 text-ink-3 text-small">
            <span className="shrink-0">{place}</span>
            <span className="px-1.5">·</span>
            <ItemName name={task.item_key} />
          </p>
          <IconButton
            icon={ChevronLeft}
            label="Previous item"
            keys="arrowleft"
            variant="secondary"
            size="md"
            disabled={isFirst}
            onClick={() => onMove(-1)}
          />
          <IconButton
            icon={ChevronRight}
            label="Next item"
            keys="arrowright"
            variant="secondary"
            size="md"
            disabled={isLast}
            onClick={() => onMove(1)}
          />
        </div>
        {error ? (
          <LoadError error={error} retry={refetch} />
        ) : data ? (
          <Said said={said} people={people} />
        ) : (
          <Waiting>
            <Skeleton className="mt-6 h-8 w-2/3" />
            <Skeleton className="mt-3 w-1/2" />
          </Waiting>
        )}
        <ButtonLink
          size="sm"
          variant="ghost"
          icon={SquareArrowOutUpRight}
          className="mt-6 -ml-3 self-start"
          to={`/tasks/${task.id}?${new URLSearchParams({ compare: origin })}`}
        >
          Open in the editor
        </ButtonLink>
      </div>
    </div>
  );
}

/** Answers large, with how sure it was and what people said who did not see them. */
function Said({ said, people }: { said?: LabelSet; people?: LabelSet }) {
  const { label_schema: schema } = useProject();
  if (!said) return <p className="mt-3 text-body text-ink-2">It said nothing about this item.</p>;
  const answers = said.annotations.filter((a) => a.kind === "answer");
  const { marks } = summarize(said.annotations, schema);
  return (
    <div className="mt-3 space-y-6">
      {answers.map((a) => {
        const question = schema.questions?.find((q) => q.id === a.class_id);
        const target = a.data.target;
        const theirs = people?.annotations.find(
          (b) => b.kind === "answer" && b.class_id === a.class_id && b.data.target === target,
        );
        const isSame = theirs && JSON.stringify(theirs.data.value) === JSON.stringify(a.data.value);
        return (
          <section key={a.id}>
            <h3 className="text-ink-2 text-small">
              {question?.title ?? a.class_id}
              {typeof target === "string" && ` · ${target}`}
            </h3>
            <p className="mt-0.5 font-[660] text-title leading-tight [overflow-wrap:anywhere]">
              {answerText(question, a.data.value)}
            </p>
            {a.confidence !== null && (
              <p className="num mt-2 flex items-center gap-3 text-ink-2 text-small">
                <span aria-hidden className="h-1.5 w-28 overflow-hidden rounded-full bg-pressed">
                  <span
                    className="block h-full rounded-full bg-accent"
                    style={{ width: `${a.confidence * 100}%` }}
                  />
                </span>
                {sure(a.confidence)} sure
              </p>
            )}
            {theirs && (
              <p
                className={cn(
                  "mt-3 flex items-center gap-2 text-body",
                  isSame ? "text-good" : "text-bad",
                )}
              >
                {isSame ? (
                  <CircleCheck className="size-4.5 shrink-0" aria-hidden />
                ) : (
                  <CircleX className="size-4.5 shrink-0" aria-hidden />
                )}
                {isSame ? (
                  "People said the same"
                ) : (
                  <span>
                    People said{" "}
                    <strong className="font-[640]">
                      {answerText(question, theirs.data.value)}
                    </strong>
                  </span>
                )}
              </p>
            )}
          </section>
        );
      })}
      {marks.length > 0 && (
        <section>
          <h3 className="text-ink-2 text-small">
            It marked{" "}
            {plural(
              marks.reduce((n, m) => n + m.count, 0),
              "thing",
            )}
          </h3>
          <ul className="mt-2 space-y-1.5">
            {marks.map((m) => (
              <li key={m.id} className="flex items-center gap-2.5 text-body">
                <Swatch color={m.color ?? "var(--ink-4)"} />
                <span className="min-w-0 flex-1 truncate">{m.name}</span>
                <span className="num font-[620]">{count(m.count)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!answers.length && !marks.length && (
        <p className="text-body text-ink-2">It found nothing here.</p>
      )}
    </div>
  );
}

/** The items around this one, to jump to. */
function Strip({ rows, at, onOpen }: { rows: Row[]; at: number; onOpen: (id: string) => void }) {
  const project = useProject();
  const here = useRef<HTMLButtonElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another item is another place in the strip
  useEffect(() => {
    const button = here.current;
    const strip = button?.closest("ul");
    if (button && strip)
      strip.scrollTo({ left: button.offsetLeft - strip.clientWidth / 2, behavior: "smooth" });
  }, [at]);
  const from = Math.max(at - 30, 0);
  return (
    <ul className="scroll-x relative mt-5 flex gap-1.5 p-1">
      {rows.slice(from, at + 31).map((r) => (
        <li key={r.id} className="shrink-0">
          <button
            type="button"
            ref={r.id === rows[at]?.id ? here : undefined}
            aria-label={r.item_key}
            aria-current={r.id === rows[at]?.id || undefined}
            onClick={() => onOpen(r.id)}
            className="block rounded-[9px] opacity-60 transition-opacity hover:opacity-100 aria-[current]:opacity-100 aria-[current]:outline-2 aria-[current]:outline-accent aria-[current]:outline-offset-1"
          >
            <Thumb item={{ ...r, modality: project.modality }} className="h-14 w-18" />
          </button>
        </li>
      ))}
    </ul>
  );
}
