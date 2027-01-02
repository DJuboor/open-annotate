/**
 * Writing the criteria that responses to this item are graded by. Each is a row with its words, its
 * points, and looks like text until somebody writes in it. Its tags and what can be done with it
 * stand only at the one that has the keys. A model may draft them: then somebody takes or removes
 * each one. It also says which of the responses at hand do what a
 * criterion says, because one that all of them meet, or none, does not tell them apart.
 */
import { ArrowDown, ArrowUp, Check, Diff, Plus, Sparkles, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { api, http, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { bringIntoSight } from "@/lib/scroll";
import { useShortcuts } from "@/lib/shortcuts";
import { useProjectQuery } from "@/shell/project";
import {
  Button,
  IconButton,
  Input,
  Kbd,
  messageOf,
  Notice,
  Select,
  Textarea,
  TextButton,
  Tooltip,
} from "@/ui";
import { useEditorActions } from "../actions";
import { useEditor, useSession } from "../context";
import { useSuggester } from "../panels/Questions";
import { onButton } from "../reading";
import { isSuggestion, type Label } from "../types";
import { Criteria } from "./Criteria";
import { type Asked, letter } from "./content";
import { isByKey, useChat, useFocus, useLabeling } from "./context";
import {
  added,
  changed,
  drafted,
  fresh,
  moved,
  pasted,
  reachable,
  readRubric,
  tagsFor,
  tagsIn,
  tellsNothing,
  type Written,
  without,
  withTag,
} from "./rubric";
import { points as inPoints } from "./score";

const TYPED = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"];
/** The model that was asked last, because the next task mostly needs the same. */
const last = { model: "" };

type Field = "criterion" | "points";

export function RubricWriter({ asked }: { asked: Asked }) {
  const { flow, order } = useChat();
  const session = useSession();
  const { id: question, title } = asked.question;
  const by = useSuggester(asked);
  const readOnly = useEditor((s) => s.readOnly);
  const labeling = useLabeling();
  const label = useEditor(() => session.answerTo(question));
  const rubric = useMemo(
    () => readRubric(label?.data.value, !!label && isSuggestion(label)),
    [label],
  );
  const focused = useFocus((f) => !f.isWriting && flow.asked?.key === asked.key);
  const isHere = focused && !labeling && !readOnly;

  const [at, setAt] = useState<string | null>(null);
  const here = rubric.find((c) => c.id === at) ?? rubric.find((c) => c.suggested) ?? rubric[0];
  const list = useRef<HTMLDivElement>(null);
  const [caret, setCaret] = useState<{ id: string; field: Field } | null>(null);
  const rowOf = (id: string) =>
    list.current?.querySelector<HTMLElement>(`[data-criterion="${CSS.escape(id)}"]`);
  useEffect(() => {
    if (!caret) return;
    const field = list.current?.querySelector<HTMLInputElement>(
      `[data-criterion="${CSS.escape(caret.id)}"] [name=${caret.field}]`,
    );
    field?.focus({ preventScroll: true });
    if (caret.field === "points") field?.select();
    const row = field?.closest("li");
    if (row) bringIntoSight(row);
  }, [caret]);

  const put = (next: Written[], merge?: string) => session.answer(question, next, undefined, merge);
  const change = (id: string, to: Partial<Written>, merge?: string) =>
    put(changed(rubric, id, to), merge);
  const goTo = (id: string | undefined) => {
    (document.activeElement as HTMLElement | null)?.blur();
    setAt(id ?? null);
    const row = id && rowOf(id);
    if (row) bringIntoSight(row);
  };
  const next = (id: string, by: 1 | -1 = 1) => rubric[rubric.findIndex((c) => c.id === id) + by];
  /** The one that waits for somebody, or else the one below. */
  const after = (id: string) => {
    const i = rubric.findIndex((c) => c.id === id);
    const others = [...rubric.slice(i + 1), ...rubric.slice(0, i)];
    return (others.find((c) => c.suggested) ?? rubric[i + 1] ?? rubric[i - 1])?.id;
  };
  const add = (below: string | null) => {
    const made = fresh();
    put(added(rubric, below, [made]));
    setAt(made.id);
    setCaret({ id: made.id, field: "criterion" });
  };
  const take = (id: string) => {
    const to = rubric.some((c) => c.suggested && c.id !== id) ? after(id) : id;
    change(id, { suggested: false });
    goTo(to);
  };
  const remove = (id: string) => {
    const to = after(id);
    put(without(rubric, id));
    goTo(to);
  };
  const open = rubric.filter((c) => c.suggested);
  const takeAll = () => put(rubric.map(({ suggested: _, ...c }) => c));
  const removeAll = () => put(rubric.filter((c) => !c.suggested));

  const models = useJudges();
  const [chosen, setChosen] = useState(last.model);
  const model = models.find((m) => m.id === chosen) ?? models[0];
  const [busy, setBusy] = useState<"draft" | "met" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const asking = useRef(new AbortController());
  useEffect(() => {
    asking.current = new AbortController();
    return () => asking.current.abort();
  }, []);
  const ask = async (what: "draft" | "met", run: (model: string) => Promise<void>) => {
    if (!model || busy) return;
    last.model = model.id;
    setBusy(what);
    setProblem(null);
    try {
      await run(model.id);
    } catch (error) {
      if (!asking.current.signal.aborted) setProblem(messageOf(error));
    } finally {
      if (!asking.current.signal.aborted) setBusy(null);
    }
  };
  const path = { task_id: session.state.workspace.task.id };
  const draft = () =>
    ask("draft", async (model_connection_id) => {
      const { data } = await http.POST("/tasks/{task_id}/predict", {
        params: { path },
        body: {
          model_connection_id,
          task: "classify",
          class_ids: [question],
          prompt: { points: [] },
        },
        signal: asking.current.signal,
      });
      const found = (data!.annotations as unknown as Label[]).find((l) => l.class_id === question);
      const before = now();
      const all = drafted(before, readRubric((found?.data as { value?: unknown })?.value, true));
      if (all.length === before.length) return setProblem("It had nothing to add. Ask it again");
      put(all);
      goTo(all[before.length]!.id);
    });
  /** As they are when an answer arrives: people go on writing until then. */
  const now = () => {
    const label = session.answerTo(question);
    return readRubric(label?.data.value, !!label && isSuggestion(label));
  };
  const unasked = rubric.filter((c) => c.criterion.trim() && !c.met_by);
  const meet = (criteria = unasked) =>
    ask("met", async (model_connection_id) => {
      if (!criteria.length) return;
      const { data } = await http.POST("/tasks/{task_id}/criteria/check", {
        params: { path },
        body: {
          model_connection_id,
          criteria: criteria.map(({ id, criterion, description }) => ({
            id,
            criterion,
            description,
          })),
        },
        signal: asking.current.signal,
      });
      const words = new Map(criteria.map((c) => [c.id, c.criterion]));
      put(
        now().map((c) => {
          const met_by = data!.met_by[c.id];
          return met_by && words.get(c.id) === c.criterion ? { ...c, met_by } : c;
        }),
      );
    });
  const canMeet = !!model && order.length > 0;
  const isMeeting = canMeet && rubric.some((c) => c.met_by);
  /** Once somebody has asked who meets them, what they write after that is asked about as well. */
  const left = (id: string) => {
    const c = now().find((x) => x.id === id);
    if (isMeeting && c?.criterion.trim() && !c.met_by) void meet([c]);
  };

  /** Enter goes on: to the next criterion, or to a new one below the last. */
  const finish = (c: Written) => {
    if (!c.criterion.trim()) return remove(c.id);
    if (c.suggested) return take(c.id);
    const following = next(c.id);
    if (following) goTo(following.id);
    else add(c.id);
  };

  useShortcuts(
    [
      {
        keys: "arrowdown",
        label: "Next criterion",
        group: "Rubric",
        repeat: true,
        run: () => (here && next(here.id) ? goTo(next(here.id)!.id) : flow.tab(1, false)),
      },
      {
        keys: "arrowup",
        label: "Previous criterion",
        group: "Rubric",
        repeat: true,
        run: () => (here && next(here.id, -1) ? goTo(next(here.id, -1)!.id) : flow.tab(-1, false)),
      },
      {
        keys: "enter",
        label: "Take the criterion that a model suggested, or write in it",
        group: "Rubric",
        when: (e) => !onButton(e),
        run: () => {
          if (!here) return add(null);
          if (here.suggested) return take(here.id);
          setAt(here.id);
          setCaret({ id: here.id, field: "criterion" });
        },
      },
      {
        keys: ["backspace", "delete"],
        label: "Remove the criterion",
        group: "Rubric",
        when: () => !!here,
        run: () => remove(here!.id),
      },
      {
        keys: "c",
        label: "New criterion below this one",
        group: "Rubric",
        run: () => add(here?.id ?? null),
      },
      ...TYPED.map((keys) => ({
        keys,
        label: { 1: "1 point, and so on. 0 is 10 points" }[keys],
        group: "Rubric",
        when: () => !!here,
        run: () =>
          change(here!.id, {
            points: (Number(keys) || 10) * (here!.points < 0 ? -1 : 1),
          }),
      })),
      {
        keys: "-",
        label: "Count for or against the response",
        group: "Rubric",
        when: () => !!here,
        run: () => change(here!.id, { points: 0 - here!.points }),
      },
      {
        keys: "alt+arrowdown",
        label: "Move the criterion down",
        group: "Rubric",
        inFields: true,
        repeat: true,
        when: () => !!here,
        run: () => put(moved(rubric, here!.id, 1)),
      },
      {
        keys: "alt+arrowup",
        label: "Move the criterion up",
        group: "Rubric",
        inFields: true,
        repeat: true,
        when: () => !!here,
        run: () => put(moved(rubric, here!.id, -1)),
      },
    ],
    isHere,
    true,
  );
  useShortcuts(
    [{ keys: "shift+g", label: "Have a model draft criteria", group: "Rubric", run: draft }],
    isHere && !!model,
    true,
  );
  useShortcuts(
    [
      {
        keys: "m",
        label: "Ask which responses do what the criteria say",
        group: "Rubric",
        run: () => void meet(),
      },
    ],
    isHere && canMeet && unasked.length > 0,
    true,
  );
  useShortcuts(
    [{ keys: "shift+enter", label: "Take all that are left", group: "Rubric", run: takeAll }],
    isHere && open.length > 1,
    true,
  );

  if (readOnly) return <Criteria rubric={rubric} points />;
  return (
    <div ref={list}>
      <ol aria-label={title} className="-mx-2.5">
        {rubric.map((c, i) => (
          <Row
            key={c.id}
            criterion={c}
            by={by}
            number={i + 1}
            isHere={isHere && c === here}
            isLast={i === rubric.length - 1}
            onHere={() => setAt(c.id)}
            onChange={(to, merge) => change(c.id, to, merge && `rubric:${c.id}:${merge}`)}
            onPaste={(text) => {
              const more = pasted(text);
              put(without(added(rubric, c.id, more), c.id));
              goTo(more.at(-1)!.id);
            }}
            onFinish={() => finish(c)}
            onLeave={() => left(c.id)}
            onTake={() => take(c.id)}
            onRemove={() => remove(c.id)}
            onMove={(by) => put(moved(rubric, c.id, by))}
          />
        ))}
      </ol>
      {!rubric.length && (
        <p className="pb-1.5 text-pretty text-ink-3">
          One thing in each criterion. Mistakes count below zero.
        </p>
      )}
      <div className="-mx-2.5 mt-1 flex flex-wrap items-center gap-0.5">
        <Tooltip content="New criterion" keys="c">
          <Button size="sm" variant="ghost" icon={Plus} className="px-2" onClick={() => add(null)}>
            Add a criterion
          </Button>
        </Tooltip>
        {model && (
          <Tooltip content={`${model.name} reads the prompt and suggests criteria`} keys="shift+g">
            <Button
              size="sm"
              variant="ghost"
              icon={Sparkles}
              className="px-2"
              loading={busy === "draft"}
              onClick={draft}
            >
              {rubric.length ? "Draft more" : "Draft criteria"}
            </Button>
          </Tooltip>
        )}
        {canMeet && unasked.length > 0 && (
          <Tooltip
            content="A criterion that all responses meet, or none, does not tell them apart"
            keys="m"
          >
            <Button
              size="sm"
              variant="ghost"
              className="px-2"
              loading={busy === "met"}
              onClick={() => void meet()}
            >
              Which responses meet them
            </Button>
          </Tooltip>
        )}
        {models.length > 1 && (
          <Select
            aria-label="Model"
            size="xs"
            className="max-w-36"
            value={model!.id}
            onChange={setChosen}
            options={models.map((m) => ({ value: m.id, label: m.name }))}
          />
        )}
        {rubric.length > 0 && (
          <span className="num ml-auto pr-2.5 text-caption text-ink-3">
            {inPoints(reachable(rubric))} to reach
          </span>
        )}
      </div>
      {problem && (
        <Notice tone="bad" className="mt-1.5">
          {problem}
        </Notice>
      )}
      {open.length > 0 && (
        <div className="-bottom-1.5 -mx-4 -mb-3 max-md:bottom-0 max-md:mb-0 sticky mt-1 flex h-10 items-center bg-surface pr-3 pl-4 max-md:bg-raised">
          <span className="num min-w-0 flex-1 text-ink-2">
            <b className="font-[640] text-ink">{open.length}</b> suggested
          </span>
          <Button size="xs" variant="ghost" onClick={removeAll}>
            Remove {open.length > 1 ? "them" : "it"}
          </Button>
          <Tooltip content="Every criterion that is left counts" keys="shift+enter">
            <Button size="xs" onClick={takeAll}>
              Take {open.length > 1 ? "all" : "it"}
            </Button>
          </Tooltip>
        </div>
      )}
    </div>
  );
}

/** The connected language models. Others cannot write, or judge what nobody trained them for. */
function useJudges(): Schemas["ModelOut"][] {
  const { permissions, trial } = useEditorActions();
  const { project } = useEditor((s) => s.workspace);
  const readOnly = useEditor((s) => s.readOnly);
  const { data: detail } = useProjectQuery(trial ? undefined : project.id);
  const { data } = api.useQuery(
    "get",
    "/orgs/{org_id}/models",
    { params: { path: { org_id: detail?.org_id ?? "" } } },
    {
      enabled: !readOnly && permissions.includes("task.annotate") && !!detail,
      staleTime: 60_000,
      retry: false,
    },
  );
  return useMemo(() => (data ?? []).filter((m) => m.kind === "openai"), [data]);
}

function Row({
  criterion: c,
  by,
  number,
  isHere,
  isLast,
  onHere,
  onChange,
  onPaste,
  onFinish,
  onLeave,
  onTake,
  onRemove,
  onMove,
}: {
  criterion: Written;
  /** Who suggested it. */
  by: string | null;
  number: number;
  /** The keys belong to it. */
  isHere: boolean;
  isLast: boolean;
  onHere: () => void;
  /** merge says what is typed, so that a word is one step to undo. */
  onChange: (to: Partial<Written>, merge?: string) => void;
  onPaste: (text: string) => void;
  onFinish: () => void;
  /** Somebody is done with its words. */
  onLeave: () => void;
  onTake: () => void;
  onRemove: () => void;
  onMove: (by: 1 | -1) => void;
}) {
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      if (c.criterion.trim()) e.currentTarget.blur();
      else onRemove();
    }
    if (e.key !== "Enter" || e.shiftKey || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    onFinish();
  };
  const { order } = useChat();
  const nothing = tellsNothing(c, order.length);
  return (
    <li
      data-criterion={c.id}
      data-active={isHere || undefined}
      onFocus={(e) => isByKey(e.target) && onHere()}
      onClickCapture={onHere}
      className={cn(
        "rounded-sm px-2.5 py-0.5 transition-colors duration-150",
        isHere && "pointer-fine:bg-hover",
      )}
    >
      <div className="flex items-start gap-1">
        {c.suggested && (
          <span
            title={`Suggested by ${by ?? "a model"}`}
            className="mt-3.25 mr-1 size-1.5 shrink-0 rounded-full bg-accent"
          />
        )}
        <Textarea
          name="criterion"
          rows={1}
          aria-label={`Criterion ${number}${c.suggested ? ", suggested" : ""}`}
          placeholder="One thing that a good answer does, or a mistake"
          value={c.criterion}
          onChange={(e) => onChange({ criterion: e.target.value }, "words")}
          onPaste={(e) => {
            const text = e.clipboardData.getData("text/plain").trim();
            if (c.criterion.trim() || !text.includes("\n")) return;
            e.preventDefault();
            onPaste(text);
          }}
          onKeyDown={onKeyDown}
          onBlur={onLeave}
          className={cn(PLAIN, "scroll-my-2 px-1.5 py-1.5 -ml-1.5 text-small")}
        />
        {nothing && !isHere && (
          <span title={nothing} className="shrink-0 pt-2 text-caption text-ink-3">
            {nothing.split(",", 1)[0]}
          </span>
        )}
        <Points
          value={c.points}
          onChange={(points) => onChange({ points }, "points")}
          onKeyDown={onKeyDown}
          label={`Points of criterion ${number}`}
        />
      </div>
      {isHere && (
        <div className={cn("flex min-h-8 flex-wrap items-center gap-x-2", c.suggested && "pl-3.5")}>
          <MetBy criterion={c} nothing={nothing} />
          <Tags
            tags={c.tags}
            onChange={(tags) => onChange({ tags }, "tags")}
            onKeyDown={onKeyDown}
            label={`Tags of criterion ${number}`}
          />
          <span className="ml-auto flex items-center">
            {c.suggested ? (
              <Button size="xs" icon={Check} onClick={onTake}>
                Take it
                <Kbd keys="enter" className="pointer-coarse:hidden" />
              </Button>
            ) : (
              <>
                <IconButton
                  size="xs"
                  icon={Diff}
                  label={
                    c.points < 0 ? "Count it for the response" : "Count it against the response"
                  }
                  keys="-"
                  onClick={() => onChange({ points: 0 - c.points })}
                />
                <IconButton
                  size="xs"
                  icon={ArrowUp}
                  label="Move up"
                  keys="alt+arrowup"
                  disabled={number === 1}
                  onClick={() => onMove(-1)}
                />
                <IconButton
                  size="xs"
                  icon={ArrowDown}
                  label="Move down"
                  keys="alt+arrowdown"
                  disabled={isLast}
                  onClick={() => onMove(1)}
                />
              </>
            )}
            <IconButton size="xs" icon={X} label="Remove" keys="backspace" onClick={onRemove} />
          </span>
        </div>
      )}
    </li>
  );
}

/** A field that looks like text until the caret is in it. */
const PLAIN = "not-focus:border-transparent not-focus:bg-transparent not-focus:hover:bg-hover";

/** Which of the responses at hand do what a criterion says, by their letters. */
function MetBy({ criterion, nothing }: { criterion: Written; nothing: string | null }) {
  const { order } = useChat();
  const { met_by } = criterion;
  if (!met_by || !order.length) return null;
  const names = order.flatMap((r, i) => (met_by.includes(r.id) ? [letter(i)] : []));
  return (
    <p className="flex items-center gap-1.5 text-caption text-ink-2">
      <span className="sr-only">
        {names.length ? `Met by ${names.join(", ")}.` : "Met by none."}
      </span>
      <span aria-hidden className="flex gap-0.5">
        {order.map((r, i) => (
          <span
            key={r.id}
            className={cn(
              "grid size-4.5 place-items-center rounded-[5px] font-[640] text-micro",
              met_by.includes(r.id)
                ? "bg-ink text-canvas"
                : "text-ink-3 shadow-[inset_0_0_0_1px_var(--line-2)]",
            )}
          >
            {letter(i)}
          </span>
        ))}
      </span>
      {nothing && <span className="text-pretty text-need-ink">{nothing}</span>}
    </p>
  );
}

/** A number that may be below zero. What is not one yet, such as a minus, stays as it is typed. */
function Points({
  value,
  onChange,
  onKeyDown,
  label,
}: {
  value: number;
  onChange: (points: number) => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
  label: string;
}) {
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <Input
      name="points"
      size="xs"
      inputMode="decimal"
      autoComplete="off"
      aria-label={label}
      value={typed ?? String(value).replace("-", "−")}
      onFocus={(e) => e.target.select()}
      onChange={(e) => {
        setTyped(e.target.value);
        const points = Number(e.target.value.replace("−", "-").replace(",", "."));
        if (e.target.value.trim() && Number.isFinite(points)) onChange(points);
      }}
      onBlur={() => setTyped(null)}
      onKeyDown={onKeyDown}
      className={cn(
        PLAIN,
        "num mt-0.5 -mr-1.5 w-10 shrink-0 px-1.5 text-right",
        value < 0 ? "text-bad" : "text-ink-2",
      )}
    />
  );
}

const SHOWN = 6; // tags to choose from

/** Tags with commas between them. Those that were used before complete what is typed. */
function Tags({
  tags,
  onChange,
  onKeyDown,
  label,
}: {
  tags: string[];
  onChange: (tags: string[]) => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
  label: string;
}) {
  const field = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const known = useKnownTags();
  const offered = typed === null ? [] : tagsFor(typed, known).slice(0, SHOWN);
  const set = (text: string) => {
    setTyped(text);
    onChange(tagsIn(text));
  };
  const [mark, setMark] = useState<[number, number] | null>(null);
  useEffect(() => {
    if (mark) field.current?.setSelectionRange(...mark);
  }, [mark]);
  return (
    <div className="min-w-28 flex-1">
      <Input
        ref={field}
        name="tags"
        size="xs"
        autoComplete="off"
        autoCapitalize="none"
        aria-label={label}
        placeholder="Tags"
        value={typed ?? tags.join(", ")}
        onFocus={() => setTyped(tags.length ? `${tags.join(", ")}, ` : "")}
        onBlur={() => setTyped(null)}
        onChange={(e) => {
          const text = e.target.value;
          const isAdded = (e.nativeEvent as InputEvent).inputType === "insertText";
          const begun = text.slice(text.lastIndexOf(",") + 1).trimStart();
          const [tag] = begun && isAdded ? tagsFor(text, known) : [];
          set(tag ? text + tag.slice(begun.length) : text);
          // The rest of the tag is selected: the next letter takes its place.
          if (tag) setMark([text.length, text.length + tag.length - begun.length]);
        }}
        onKeyDown={onKeyDown}
        className={cn(PLAIN, "-ml-1.5 px-1.5 text-caption text-ink-2")}
      />
      {offered.length > 0 && (
        <p className="flex flex-wrap gap-x-2.5 gap-y-1 px-1.5 pt-0.5 text-caption">
          {offered.map((tag) => (
            <TextButton
              key={tag}
              tabIndex={-1}
              // The caret stays in the field.
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => set(`${withTag(typed!, tag)}, `)}
              className="pointer-coarse:py-2"
            >
              {tag}
            </TextButton>
          ))}
        </p>
      )}
    </div>
  );
}

/** The tags of this rubric and of those that were written in this project before. */
function useKnownTags(): string[] {
  const { trial } = useEditorActions();
  const session = useSession();
  const { project, label_schema } = useEditor((s) => s.workspace);
  const { data } = api.useQuery(
    "get",
    "/projects/{project_id}/criteria/tags",
    { params: { path: { project_id: project.id } } },
    { enabled: !trial, staleTime: 60_000, retry: false },
  );
  const question = label_schema.questions?.find((q) => q.type === "rubric");
  const label = useEditor(() => (question ? session.answerTo(question.id) : undefined));
  return useMemo(
    () => [
      ...new Set([...readRubric(label?.data.value, false).flatMap((c) => c.tags), ...(data ?? [])]),
    ],
    [label, data],
  );
}
