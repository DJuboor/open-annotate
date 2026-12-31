/**
 * Deciding what people answered differently. Where most said the same, that is proposed and only
 * needs a glance: a pile for each answer, and a click puts a photo elsewhere. Those that are still
 * to decide come first, large and one at a time.
 */
import { Ellipsis, PencilLine } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Schemas } from "@/api/client";
import { workAt } from "@/editor/addresses";
import { cn } from "@/lib/cn";
import { count } from "@/lib/format";
import { PHONE, useMedia } from "@/lib/media";
import { useShortcuts } from "@/lib/shortcuts";
import { useProject } from "@/shell/project";
import { Avatar, Button, ButtonLink, Kbd, OptionList, Popover, Swatch, Thumb } from "@/ui";
import { Preview } from "../datasets/preview/Preview";
import { partOf } from "../datasets/said";
import { things } from "../projects/workflow";
import { type Answer, answersFor, colorOf, nameOf, othersOf } from "./answers";
import type { Doubt, DoubtTask, Side } from "./doubts";
import { givenIn, isText, KEY, keyOf, Piles, same, TwoPiles } from "./Piles";

type Question = Schemas["Question"];

/** Who says something else than people did, by the kind of the group, and what they say. */
const OTHERS: Partial<Record<Doubt["kind"], (items: string) => [who: string, says: string]>> = {
  unlike_neighbors: (items) => [`Similar ${items}`, "are called this"],
  model: () => ["A model", "is sure of this"],
};

export function Decide({
  doubt,
  sides,
  tasks,
  chosen,
  onDecide,
  onTakeBack,
}: {
  doubt: Doubt;
  /** The two answers that the whole group is about. Without them each task has its own. */
  sides?: [Side, Side];
  tasks: DoubtTask[];
  chosen: ReadonlyMap<string, unknown>;
  onDecide: (task: DoubtTask, value: unknown) => void;
  onTakeBack: (task: DoubtTask) => void;
}) {
  const { label_schema: schema, modality } = useProject();
  const questionOf = (task: DoubtTask) => schema.questions?.find((q) => q.id === task.question_id);
  const unsure = tasks.filter((t) => !chosen.has(t.task_id));
  const [at, setAt] = useState<string | null>(null);
  const current = unsure.find((t) => t.task_id === at) ?? unsure[0];
  const question = current && questionOf(current);
  const last = useRef<DoubtTask[]>([]);
  const top = useRef<HTMLDivElement>(null);
  const isBack = useRef(false);
  const pick = (value: unknown) => {
    if (!current) return;
    // The next one is there at once, so that a hand can stay on the keys.
    const i = unsure.indexOf(current);
    setAt((unsure[i + 1] ?? unsure[i - 1])?.task_id ?? null);
    last.current.push(current);
    onDecide(current, value);
  };
  // The button that somebody chose is gone with its photo, and the keys belong to this sheet.
  useEffect(() => {
    const isLost = !!current?.task_id && document.activeElement === document.body;
    if (isLost) top.current?.closest<HTMLElement>("[data-sheet]")?.focus({ preventScroll: true });
  }, [current?.task_id]);
  const again = (task: DoubtTask) => {
    onTakeBack(task);
    setAt(task.task_id);
    isBack.current = true;
  };
  // Once it is drawn: what is added above the others would move them out of sight.
  useLayoutEffect(() => {
    if (isBack.current) top.current?.scrollIntoView();
    isBack.current = false;
  });
  const move = (by: 1 | -1) => {
    const next = current && unsure[unsure.indexOf(current) + by];
    if (next) setAt(next.task_id);
  };
  useShortcuts(
    [
      { ...KEY, keys: "arrowright", label: "Next", repeat: true, run: () => move(1) },
      { ...KEY, keys: "arrowleft", label: "Previous", repeat: true, run: () => move(-1) },
    ],
    !!current,
  );
  useShortcuts([
    {
      ...KEY,
      keys: ["backspace", "mod+z"],
      label: "Take back the last decision",
      run: () => {
        const task = last.current.pop();
        if (task) again(task);
      },
    },
  ]);

  const answers = current ? answersFor(current, question, sides) : [];
  useShortcuts(
    answers.map((a) => ({
      ...KEY,
      keys: a.key,
      label: `It is ${a.name}`,
      run: () => pick(a.value),
    })),
    answers.length > 0,
  );
  const [picking, setPicking] = useState(false);
  const others = othersOf(question, answers);
  useShortcuts(
    [{ ...KEY, keys: "s", label: "Something else", run: () => setPicking(true) }],
    others.length > 0,
  );

  const [other, says] = OTHERS[doubt.kind]?.(things(2, modality)) ?? [];
  const said = current ? givenIn(current).reduce((n, s) => n + s.count, 0) : 0;
  const whyOf = ({ value }: Answer) => {
    if (current?.proposed != null && said > 1 && same(value, current.proposed))
      return "Most said this";
    if (current?.suggested != null && same(value, current.suggested)) return `${other} ${says}`;
  };
  const isPhone = useMedia(PHONE);
  return (
    <div ref={top} className="space-y-8">
      {current && (
        <section aria-label="To decide">
          <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_21rem] lg:gap-8">
            <Large key={current.task_id} task={current} />
            <div className="flex flex-col gap-2.5">
              <p className="num text-ink-3 text-small max-lg:hidden">
                {unsure.length === 1
                  ? "The last one to decide"
                  : `${count(unsure.length)} to decide`}
              </p>
              {!sides && question && (schema.questions?.length ?? 0) > 1 && (
                <h3 className="font-[620] text-body">
                  {question.title}
                  {current.target && (
                    <span className="font-normal text-ink-2"> ({partOf(current.target)})</span>
                  )}
                </h3>
              )}
              <div className={cn("grid gap-2", answers.length > 1 && "max-lg:grid-cols-2")}>
                {answers.map((a) => (
                  <button
                    key={keyOf(a.value)}
                    type="button"
                    onClick={() => pick(a.value)}
                    className="flex min-h-15 items-center gap-3 rounded-md bg-pressed px-4 py-3 text-left font-[600] text-reading transition-[background-color,scale] hover:bg-line-2 active:scale-[0.98]"
                  >
                    {a.color && <Swatch color={a.color} className="size-3.5" />}
                    <span className="min-w-0 flex-1 leading-snug">
                      <span className="line-clamp-3">{a.name}</span>
                      {whyOf(a) && (
                        <span className="block font-[480] text-caption text-ink-2">{whyOf(a)}</span>
                      )}
                    </span>
                    <Voters of={a} />
                    <span className="max-lg:hidden">
                      <Kbd keys={a.key} />
                    </span>
                  </button>
                ))}
              </div>
              {question && others.length > 0 && (
                <Other
                  key={current.task_id}
                  question={question}
                  options={others}
                  open={picking}
                  onOpen={setPicking}
                  onPick={pick}
                />
              )}
              <ButtonLink
                variant="ghost"
                size="sm"
                icon={PencilLine}
                // A phone needs the room, unless this is the only way to another answer.
                className={cn("self-start", others.length > 0 && "max-lg:hidden")}
                to={
                  current.state === "review"
                    ? workAt(current.task_id, "review")
                    : `/tasks/${current.task_id}`
                }
              >
                Open in the editor
              </ButtonLink>
            </div>
          </div>
          {unsure.length > 1 && (
            <div className="scroll-x -mx-1 mt-3 flex gap-1.5 overflow-x-auto p-1">
              {unsure.map((t) => (
                <button
                  key={t.task_id}
                  type="button"
                  aria-label={t.item.key}
                  aria-current={t === current || undefined}
                  onClick={() => setAt(t.task_id)}
                  className="shrink-0 rounded-sm opacity-60 outline-offset-2 transition-opacity hover:opacity-100 aria-[current]:opacity-100 aria-[current]:outline-2 aria-[current]:outline-need"
                >
                  {isText(t) ? (
                    <span className="block max-w-52 truncate rounded-sm bg-pressed px-3 py-2 text-small">
                      {t.item.preview}
                    </span>
                  ) : (
                    <Thumb item={t.item} className="size-14 rounded-sm" />
                  )}
                </button>
              ))}
            </div>
          )}
        </section>
      )}
      {(!current || !isPhone) &&
        (sides ? (
          <TwoPiles
            sides={sides}
            tasks={tasks}
            chosen={chosen}
            other={other}
            onDecide={onDecide}
            onAgain={again}
          />
        ) : (
          <Piles
            tasks={tasks}
            chosen={chosen}
            nameOf={(task, value) => nameOf(questionOf(task), value)}
            colorOf={(task, value) => colorOf(questionOf(task), value)}
            other={other}
            onDecide={onDecide}
            onAgain={again}
          />
        ))}
    </div>
  );
}

/** An item as large as there is room. Words need less of it than pictures. */
const Large = ({ task }: { task: DoubtTask }) => (
  <div
    className={cn(
      "relative w-full overflow-y-auto rounded-lg bg-sunken",
      isText(task)
        ? "h-[min(38vh,23rem)] max-lg:h-[30dvh]"
        : "h-[min(56vh,38rem)] max-lg:h-[44dvh]",
    )}
  >
    <Preview item={{ ...task.item, url: task.url, content: task.content }} />
  </div>
);

/** How many said it, and who, where a reviewer may know them. */
function Voters({ of: { count, people = [] } }: { of: Answer }) {
  if (!count) return null;
  return (
    <span
      className="flex shrink-0 items-center gap-0.5"
      title={people.map((p) => p.name).join(", ")}
    >
      <span className="contents max-lg:hidden">
        {people.slice(0, 3).map((p) => (
          <Avatar key={p.id} name={p.name} size="sm" isOnlyName={!p.has_account} />
        ))}
      </span>
      <span className="num ml-1 min-w-4 text-right font-[640] text-ink text-small">{count}</span>
    </span>
  );
}

/** Any other answer that the question has. */
function Other({
  question,
  options,
  open,
  onOpen,
  onPick,
}: {
  question: Question;
  options: ReturnType<typeof othersOf>;
  open: boolean;
  onOpen: (open: boolean) => void;
  onPick: (value: unknown) => void;
}) {
  const isSeveral = question.type === "multiselect";
  const [several, setSeveral] = useState<string[]>([]);
  const alone = question.options?.filter((o) => o.alone).map((o) => o.id) ?? [];
  const toggle = (id: string) =>
    setSeveral((before) => {
      if (before.includes(id)) return before.filter((v) => v !== id);
      return alone.includes(id) ? [id] : [...before.filter((v) => !alone.includes(v)), id];
    });
  const done = (value: unknown) => {
    onOpen(false);
    onPick(value);
  };
  return (
    <Popover
      open={open}
      onOpenChange={onOpen}
      className="flex w-72 flex-col p-0"
      trigger={
        <Button icon={Ellipsis} className="w-full">
          Something else
          <Kbd keys="s" className="max-lg:hidden" />
        </Button>
      }
    >
      <OptionList
        className="max-h-80"
        placeholder={question.title}
        stays={isSeveral}
        chosen={isSeveral ? new Set(several) : undefined}
        options={options.map(({ value, name }) => {
          const color = colorOf(question, value);
          return {
            value: String(value),
            text: name,
            label: (
              <span className="inline-flex items-center gap-2">
                {color && <Swatch color={color} />}
                {name}
              </span>
            ),
          };
        })}
        onPick={(id) =>
          isSeveral ? toggle(id) : done(options.find((o) => String(o.value) === id)!.value)
        }
      />
      {isSeveral && (
        <div className="grid border-t p-2">
          <Button
            variant="primary"
            disabled={!several.length}
            onClick={() =>
              done((question.options ?? []).map((o) => o.id).filter((id) => several.includes(id)))
            }
          >
            {several.length > 1 ? `It is these ${several.length}` : "It is this"}
          </Button>
        </div>
      )}
    </Popover>
  );
}
