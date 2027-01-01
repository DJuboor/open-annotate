/**
 * /projects/:projectId/grid: a wall of items, answered with the keyboard or by painting an answer
 * over them, and sent together.
 */
import {
  ArrowLeft,
  BookOpen,
  CircleCheck,
  Grid2x2,
  Grid2x2X,
  Grid3x3,
  Sparkles,
  Square,
  Undo2,
} from "lucide-react";
import {
  type PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate, useParams } from "react-router";
import { useStore } from "zustand";
import { refresh } from "@/api/client";
import { pathNow, useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { useMedia } from "@/lib/media";
import { useShortcuts } from "@/lib/shortcuts";
import { checkable } from "@/pages/projects/objects/checkable";
import { type Project, useProjectQuery } from "@/shell/project";
import { ShortcutHelp } from "@/shell/ShortcutHelp";
import {
  Button,
  ButtonLink,
  Empty,
  IconButton,
  Kbd,
  LoadError,
  Markdown,
  messageOf,
  Notice,
  Popover,
  Select,
  Sheet,
  Skeleton,
  Slider,
  Swatch,
  TextButton,
  toast,
  toastError,
  useTitle,
  Waiting,
} from "@/ui";
import { forgetDone, JustDone, justDid, leaveDone, useDoneHere } from "../JustDone";
import { type Choice, choicesOf } from "../panels/answerKeys";
import { FEW } from "../panels/attributeKeys";
import { toggled } from "../panels/fields";
import { newId, type Question } from "../types";
import { between, gridQuestions, tileAt, tilesAlong, type Wall, wallsFor, whyNoGrid } from "./fit";
import { Large } from "./Large";
import { AnswerSheet, ManyAnswers } from "./ManyAnswers";
import { TileView } from "./Tile";
import {
  answeredIn,
  answerOf,
  GridWork,
  isAskedIn,
  isUnchecked,
  nextOpen,
  progressIn,
  type Tile,
} from "./work";

const WIDTH = "oa-grid-width"; // how wide people like the tiles, in pixels
const HOLD = 420; // ms after which a resting finger opens an item
const NARROW = 768;

const keyOf = ({ modality }: Project) => `${WIDTH}-${modality}`;
function usualWidth(project: Project): number {
  const narrow = window.innerWidth < NARROW;
  const usual = project.modality === "text" ? (narrow ? 190 : 280) : narrow ? 130 : 230;
  return Number(localStorage.getItem(keyOf(project))) || usual;
}

/** The wall whose tiles are closest to a width. */
function closest(walls: readonly Wall[], total: number, wanted: number): number {
  let best = 0;
  walls.forEach(({ columns }, i) => {
    const away = (n: number) => Math.abs(total / n - wanted);
    if (away(columns) < away(walls[best]!.columns)) best = i;
  });
  return best;
}

export default function GridPage() {
  const { projectId = "" } = useParams();
  const { data: project, error, refetch } = useProjectQuery(projectId);
  const [work, setWork] = useState<GridWork | null>(null);
  const allowed = project?.permissions.includes("task.annotate") ?? false;
  const reason = project && whyNoGrid(project);
  const schema = project?.label_schema;
  useTitle(project?.name);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a refreshed project must not start over
  useEffect(() => {
    if (!schema || !allowed || reason) return;
    let work: GridWork | null = null;
    const leave = () => void work?.close();
    const back = (event: PageTransitionEvent) => event.persisted && window.location.reload();
    // Not at once: in development React mounts twice, which would take tasks and return them.
    const timer = setTimeout(() => {
      const walls = wallsFor(window.innerWidth, window.innerHeight - 140, 1.33);
      const { columns, rows } = walls[closest(walls, window.innerWidth, usualWidth(project))]!;
      work = new GridWork(projectId, schema, columns * rows);
      setWork(work);
      void work.fill();
    });
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", back);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", back);
      leave();
    };
  }, [projectId, !schema, allowed, reason]);

  if (error && !project) return <LoadError error={error} retry={refetch} className="pt-40" />;
  if (!project) return null;
  if (reason || !allowed) {
    return (
      <Empty
        icon={Grid2x2X}
        title={
          allowed ? "This project needs the normal editor" : "You cannot label in this project"
        }
        className="pt-40"
        action={
          <>
            <ButtonLink to={`/projects/${projectId}`}>Go to the project</ButtonLink>
            {checkable(project).length > 0 && project.permissions.includes("task.review") && (
              <ButtonLink to={`/projects/${projectId}/objects`}>Check objects</ButtonLink>
            )}
            {allowed && (
              <ButtonLink to={`/projects/${projectId}/label`} variant="primary">
                Label one by one
              </ButtonLink>
            )}
          </>
        }
      >
        {allowed ? reason : "Ask somebody who manages it to give you a role that can label."}
      </Empty>
    );
  }
  if (!work) return null;
  return <Answering key={projectId} project={project} work={work} />;
}

function Answering({ project, work }: { project: Project; work: GridWork }) {
  const go = useNavigate();
  const done = useDoneHere();
  const { tiles, sending, loading, error, exhausted, canUndo } = useStore(work.store);
  const questions = useMemo(() => gridQuestions(project.label_schema), [project.label_schema]);
  const first = questions.find((q) => q.required) ?? questions[0]!;
  const [questionId, setQuestionId] = useState(first.id);
  const question = questions.find((q) => q.id === questionId) ?? questions[0]!;
  const choices = useMemo(() => choicesOf(question), [question]);
  /** More than digits can choose, so they are found by typing and letters mean nothing else. */
  const isLong = choices.length > FEW;
  const [{ cursor: wanted, anchor: from }, setPlace] = useState({ cursor: 0, anchor: 0 });
  // A step in the history, so that Back closes the large item and stays on the page.
  const { one, openPanel, closePanel } = useAddress();
  const large = one("large") !== null;
  const setLarge = (on: boolean) => (on ? openPanel : closePanel)({ large: on ? "1" : null });
  const [reading, setReading] = useState(false);

  const small = useMedia("(max-width: 767.98px)");
  const [touch, setTouch] = useState(() => window.matchMedia("(pointer: coarse)").matches);
  /** The answer in hand: a click or a sweep over items gives it to them. */
  const [paint, setPaint] = useState<Choice | null>(null);
  const [liked, setLiked] = useState(() => usualWidth(project));

  const cursor = Math.min(wanted, tiles.length - 1);
  const anchor = Math.min(from, tiles.length - 1);
  const area = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });
  const isText = project.modality === "text";
  const walls = useMemo(
    () => (box.width ? wallsFor(box.width, box.height, isText ? 1.5 : small ? 1.1 : 1.33) : []),
    [box, isText, small],
  );
  const chosenWall = walls.length ? closest(walls, box.width, liked) : 0;
  const { columns: wide, rows: high } = walls[chosenWall] ?? { columns: 6, rows: 4 };
  // The last ones may be larger, because no others come.
  const few = exhausted && tiles.length > 0 && tiles.length < wide * high;
  const wall = (few && walls.find((w) => w.columns * w.rows >= tiles.length)) || {
    columns: wide,
    rows: high,
  };
  const { columns, rows } = wall;
  const selection = useMemo(
    () => new Set(cursor < 0 ? [] : between(anchor, cursor, columns, tiles.length)),
    [anchor, cursor, columns, tiles.length],
  );
  const ready = tiles.filter(work.isReady).length;
  const suggested = tiles.filter((t) =>
    questions.some((q) => isUnchecked(t, answerOf(t, q.id))),
  ).length;

  useLayoutEffect(() => {
    const element = area.current!;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      setBox({ width, height });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);
  useEffect(() => leaveDone, []);
  useEffect(
    () =>
      work.store.subscribe((now, was) => now.canUndo && now.tiles !== was.tiles && forgetDone()),
    [work],
  );
  useEffect(() => {
    if (box.width) work.resize(wide * high);
  }, [work, box.width, wide, high]);

  const move = (step: number, extend: boolean) => {
    if (!tiles.length) return;
    const next = cursor + step;
    // A selection is a rectangle, so it does not go around the edges.
    const wraps =
      Math.abs(step) === 1 && Math.floor(next / columns) !== Math.floor(cursor / columns);
    if (next < 0 || next >= tiles.length || (extend && wraps)) return;
    setPlace({ cursor: next, anchor: extend ? anchor : next });
  };

  const ask = useCallback((id: string) => {
    setQuestionId(id);
    setPaint(null);
    setPlace({ cursor: 0, anchor: 0 });
  }, []);

  /** Asks the next question once this one has all its answers. Where several fit, Enter does. */
  const goOnAsking = useCallback(() => {
    const { tiles } = work.state;
    if (question.type === "multiselect" || answeredIn(tiles, question) < tiles.length) return;
    const next = nextOpen(tiles, questions, question);
    if (next) ask(next.id);
  }, [work, questions, question, ask]);

  /** Answers for all selected items and goes on, unless more than one answer may be right. */
  const answer = useCallback(
    (choice: Choice, indexes: Iterable<number>, goOn: boolean) => {
      const list = [...indexes];
      const { tiles } = work.state;
      const chosen = list.map((i) => tiles[i]).filter((t) => !!t);
      if (!chosen.length) return;
      if (question.type === "multiselect") {
        const add = chosen.some((t) => !valuesOf(t, question).includes(choice.value));
        const stroke = newId();
        for (const tile of chosen)
          work.answer([tile.task.task_id], question, combined(tile, question, choice, add), stroke);
        return;
      }
      work.answer(
        chosen.map((t) => t.task.task_id),
        question,
        choice.value,
      );
      if (!goOn) return;
      let next = Math.max(...list) + 1;
      while (tiles[next] && !isAskedIn(tiles[next]!, question)) next++;
      if (next < tiles.length) setPlace({ cursor: next, anchor: next });
      else setPlace(({ cursor }) => ({ cursor, anchor: cursor }));
    },
    [work, question],
  );
  const waiting = ready ? undefined : nextOpen(tiles, questions, question);
  const following = answeredIn(tiles, question) === tiles.length ? waiting : undefined;
  const accept = () => {
    work.acceptSuggestions();
    goOnAsking();
  };

  const clear = () =>
    work.answer(
      [...selection].map((i) => tiles[i]!.task.task_id),
      question,
      null,
    );

  /** Goes to what was taken back, because the next answer is meant for that. */
  const undo = () => {
    const undone = work.undo();
    if (!undone) return;
    if (undone.question && undone.question !== question.id) ask(undone.question);
    setPlace({ cursor: undone.index, anchor: undone.index });
  };

  const submit = async () => {
    if (following) return ask(following.id);
    if (!ready) {
      toast(
        suggested
          ? "Accept the suggestions first, or choose another answer"
          : questions.length > 1
            ? `Answer “${question.title}” of at least one item first`
            : "Answer at least one item first",
      );
      return;
    }
    // An answer in hand stays there for the next page of the same question.
    if (question === first) setPlace({ cursor: 0, anchor: 0 });
    else ask(first.id);
    const done = await work.submit();
    void refresh(
      "/projects/{project_id}",
      "/projects/{project_id}/tasks/query",
      "/me/work",
      "/me/tasks",
      "/me/finished",
    );
    if (done.length < ready) {
      toast(
        `${plural(ready - done.length, "item")} could not be submitted. The reason is on each of them`,
        undefined,
        "bad",
      );
    }
    if (!done.length) return;
    justDid({
      taskId: done[0]!.task.task_id,
      text: `Submitted ${plural(done.length, "item")}`,
      undo: () =>
        void work.takeBack(done).then((failed) => {
          if (failed.length) toastError(failed[0]);
          setPlace({ cursor: 0, anchor: 0 });
        }),
      at: pathNow(),
    });
  };

  const turn = (step: 1 | -1) => {
    const next = questions[questions.indexOf(question) + step];
    if (!next) return;
    ask(next.id);
  };

  const type = (choice: Choice) => {
    if (paint && !large) return setPaint(choice);
    answer(choice, selection, true);
    goOnAsking();
  };
  const acceptKeys = isLong ? "shift+a" : "a";
  const arrows = [
    ["arrowright", 1, "Next item"],
    ["arrowleft", -1, "Previous item"],
    ["arrowdown", columns, "Item below"],
    ["arrowup", -columns, "Item above"],
  ] as const;
  useShortcuts([
    ...arrows.map(([keys, step, label]) => ({
      keys,
      label,
      group: "Items",
      repeat: true,
      run: () => move(step, false),
    })),
    ...arrows.map(([keys, step], i) => ({
      keys: `shift+${keys}`,
      label: i ? undefined : "Select several",
      group: "Items",
      repeat: true,
      run: () => !large && move(step, true),
    })),
    {
      keys: "mod+a",
      label: "Select all",
      group: "Items",
      run: () => setPlace({ anchor: 0, cursor: tiles.length - 1 }),
    },
    { keys: "space", label: "Open it large", group: "Items", run: () => setLarge(!large) },
    ...choices.flatMap((choice) =>
      choice.key === undefined
        ? []
        : {
            keys: choice.key,
            label: choice.name,
            group: "Answers",
            run: () => type(choice),
          },
    ),
    {
      keys: isLong ? ["backspace", "delete"] : ["x", "backspace", "delete"],
      label: "Take the answer away",
      group: "Answers",
      run: clear,
    },
    {
      keys: acceptKeys,
      label: "Accept all suggestions",
      group: "Answers",
      run: accept,
    },
    { keys: "mod+z", label: "Undo", group: "Answers", run: undo },
    {
      keys: "enter",
      label: "Submit what is answered",
      group: "Items",
      run: (event) => {
        const button = (event.target as Element | null)?.closest?.<HTMLElement>("button, a");
        if (button && !button.closest("[data-tile]")) button.click();
        else void submit();
      },
    },
    {
      keys: "escape",
      run: () => {
        if (large) setLarge(false);
        else if (paint) setPaint(null);
        else setPlace({ cursor, anchor: cursor });
      },
    },
  ]);
  useShortcuts(
    [
      { keys: "]", label: "Next question", group: "Questions", run: () => turn(1) },
      { keys: "[", label: "Previous question", group: "Questions", run: () => turn(-1) },
    ],
    questions.length > 1,
  );

  // --- Mouse and fingers: with an answer in hand they give it to every item they cross.
  // Without one, a click selects, dragging selects a rectangle, and a tap opens.

  const stroke = useRef<Stroke | null>(null);
  const place = (event: PointerEvent): [number, number] => {
    const { left, top } = area.current!.getBoundingClientRect();
    return [(event.clientX - left) / box.width, (event.clientY - top) / box.height];
  };
  const give = (indexes: number[], { add, id }: Stroke, choice: Choice) => {
    for (const index of indexes) {
      const tile = work.state.tiles[index];
      // Taking an answer away leaves items alone that have another one.
      if (tile && (add || valuesOf(tile, question).includes(choice.value)))
        work.answer([tile.task.task_id], question, combined(tile, question, choice, add), id);
    }
  };
  const press = (event: PointerEvent) => {
    const isTouch = event.pointerType === "touch";
    setTouch(isTouch);
    if (event.button !== 0 || !event.isPrimary || (event.target as Element).closest("[data-open]"))
      return;
    const at = place(event);
    const index = tileAt(wall, ...at);
    const tile = tiles[index];
    if (!tile) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const has = !!paint && valuesOf(tile, question).includes(paint.value);
    const unchecked = isUnchecked(tile, answerOf(tile, question.id));
    const now: Stroke = { id: newId(), at, index, add: !has || unchecked, moved: false };
    stroke.current = now;
    if (isTouch)
      now.hold = setTimeout(() => {
        stroke.current = null;
        setPlace({ cursor: index, anchor: index });
        setLarge(true);
      }, HOLD);
    else if (paint) give([index], now, paint);
    else setPlace({ cursor: index, anchor: event.shiftKey ? anchor : index });
  };
  const drag = (event: PointerEvent) => {
    const now = stroke.current;
    if (!now) return;
    const at = place(event);
    const [dx, dy] = [(at[0] - now.at[0]) * box.width, (at[1] - now.at[1]) * box.height];
    if (!now.moved && Math.hypot(dx, dy) < (event.pointerType === "touch" ? 10 : 3)) return;
    clearTimeout(now.hold);
    now.moved = true;
    if (paint) give(tilesAlong(wall, now.at, at), now, paint);
    else if (event.pointerType !== "touch") {
      const index = tileAt(wall, ...at);
      if (tiles[index]) setPlace({ cursor: index, anchor });
    }
    now.at = at;
  };
  const lift = () => {
    const now = stroke.current;
    stroke.current = null;
    if (!now) return;
    clearTimeout(now.hold);
    if (touch && !now.moved) {
      if (!paint) return open(now.index);
      give([now.index], now, paint);
    }
    if (paint) goOnAsking();
  };
  const open = useCallback(
    (index: number) => {
      setPlace({ cursor: index, anchor: index });
      openPanel({ large: "1" });
    },
    [openPanel],
  );

  /** Answers what is selected or open; otherwise the answer is in hand from now on. */
  const choose = (choice: Choice) => {
    if (large || (selection.size > 1 && !paint)) {
      answer(choice, selection, large);
      goOnAsking();
    } else setPaint(paint?.value === choice.value ? null : choice);
  };

  const dismiss = useCallback((id: string) => work.dismiss(id), [work]);
  const current = tiles[cursor];
  const shown = large && current;
  const held = shown ? valuesOf(current, question) : [];
  const verb = touch ? "Tap or sweep" : "Click or drag";
  const hint = !tiles.length
    ? ""
    : shown
      ? touch
        ? "Swipe for the next one"
        : ""
      : paint
        ? `${verb} over ${isText ? "texts" : "photos"} that are “${paint.name}”`
        : selection.size > 1
          ? `The answer is for ${plural(selection.size, "selected item")}`
          : touch
            ? `Choose an answer, then tap ${isText ? "texts" : "photos"}`
            : `Type a ${isLong ? "name" : "number"}, or pick an answer and drag it over many`;
  const slider = walls.length > 1 && (
    <Slider
      aria-label="Size of the items"
      min={0}
      max={walls.length - 1}
      value={walls.length - 1 - chosenWall}
      onChange={(value) => {
        const width = Math.round(box.width / walls[walls.length - 1 - value]!.columns);
        localStorage.setItem(keyOf(project), String(width));
        setLiked(width);
      }}
    />
  );
  const acceptAll = suggested > 0 && (
    <Button size={small ? "lg" : "sm"} icon={Sparkles} onClick={accept}>
      Accept {small ? suggested : plural(suggested, "suggestion")}
      {!small && <Kbd keys={acceptKeys} />}
    </Button>
  );
  const send = (
    <Button
      size={small ? "lg" : "md"}
      variant="primary"
      disabled={!ready && !following}
      className={cn("min-w-28", small && "flex-1")}
      onClick={() => void submit()}
    >
      {following ? "Next question" : "Submit"}
      {ready > 0 && <span className="num">{ready}</span>}
      {!small && <Kbd keys="enter" inverted />}
    </Button>
  );
  const whichQuestion = questions.length > 1 && (
    <Select
      aria-label="Question"
      size="sm"
      className={cn("w-auto shrink-0 font-[600]", small ? "max-w-36" : "max-w-56")}
      value={question.id}
      onChange={ask}
      options={questions.map((q) => ({
        value: q.id,
        label: q.required ? `${q.title} *` : q.title,
      }))}
    />
  );
  const byId = (id: string) => choices.find((c) => c.value === id)!;
  const inHand = shown ? held : paint ? [paint.value] : [];
  const isOver = tiles.length === 0 && !loading && !error;
  return (
    <main
      data-work
      className="flex h-dvh min-w-0 flex-col bg-ground pt-[env(safe-area-inset-top)] text-small"
    >
      <header className="flex h-13 shrink-0 items-center gap-1 px-2">
        <IconButton
          icon={ArrowLeft}
          label="Leave"
          onClick={() => {
            const steps = large ? 2 : 1;
            if (window.history.state?.idx >= steps) go(-steps);
            else go(`/projects/${project.id}`);
          }}
        />
        <div className="min-w-0 flex-1 px-1">
          <h1 className="truncate font-[600] leading-4.5">{project.name}</h1>
          {done ? (
            <JustDone />
          ) : (
            <p aria-live="polite" className="num truncate text-caption text-ink-3 leading-4">
              {[
                tiles.length > 0 && progressIn(tiles, questions, ready, question),
                sending > 0 && `submitting ${sending}`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          )}
        </div>
        {!small && acceptAll}
        {slider &&
          (small ? (
            <Popover
              align="end"
              className="w-56"
              trigger={<IconButton icon={Grid2x2} label="Size of the items" />}
            >
              {slider}
            </Popover>
          ) : (
            <span className="mx-2 flex w-36 items-center gap-2.5 text-ink-3">
              <Grid3x3 className="size-4 shrink-0" aria-hidden />
              {slider}
              <Square className="size-4 shrink-0" aria-hidden />
            </span>
          ))}
        <IconButton icon={Undo2} label="Undo" keys="mod+z" disabled={!canUndo} onClick={undo} />
        {project.instructions && (
          <IconButton icon={BookOpen} label="Instructions" onClick={() => setReading(!reading)} />
        )}
      </header>
      {error ? (
        <Notice
          tone="bad"
          className="mx-2 mb-2"
          title="New items could not be loaded"
          action={<TextButton onClick={() => void work.fill()}>Try again</TextButton>}
        >
          {messageOf(error)}
        </Notice>
      ) : null}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {isOver && <Finished sending={sending > 0} projectId={project.id} />}
        <div
          ref={area}
          role="group"
          aria-label="Items"
          onPointerDown={press}
          onPointerMove={drag}
          onPointerUp={lift}
          onPointerCancel={() => {
            clearTimeout(stroke.current?.hold);
            stroke.current = null;
          }}
          onDoubleClick={(e) =>
            !paint && !touch && tiles[tileAt(wall, ...place(e as never))] && setLarge(true)
          }
          onContextMenu={(e) => touch && e.preventDefault()}
          className={cn(
            "absolute inset-0 grid touch-none gap-0.75 [-webkit-touch-callout:none]",
            tiles.length === 0 && !loading && "hidden",
          )}
          style={{
            gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
            gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
          }}
        >
          {tiles.map((tile, i) => (
            <TileView
              key={tile.task.task_id}
              tile={tile}
              index={i}
              question={question}
              questions={questions}
              current={i === cursor && !touch && !paint}
              selected={selection.size > 1 && selection.has(i)}
              ready={work.isReady(tile)}
              painting={!!paint}
              onOpen={open}
              onDismiss={dismiss}
            />
          ))}
          {loading && tiles.length === 0 && (
            <Waiting>
              {Array.from({ length: columns * rows }, (_, i) => (
                <Skeleton key={i} className="h-full rounded-none" />
              ))}
            </Waiting>
          )}
        </div>
        {shown && (
          <Large
            tile={current}
            question={question}
            onStep={(by) => move(by, false)}
            onClose={() => setLarge(false)}
          />
        )}
      </div>
      <footer
        data-answers
        className={cn(
          "shrink-0 pb-[env(safe-area-inset-bottom)]",
          !small && isLong && "px-4 py-2.5",
          !small &&
            !isLong &&
            "grid grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(max-content,1fr)] items-center gap-4 px-4 py-2.5",
          isOver && "hidden",
        )}
      >
        {isLong && !small ? (
          <ManyAnswers
            question={question}
            held={inHand}
            disabled={!current}
            onChoose={(id, typed) => (typed ? type : choose)(byId(id))}
          >
            <span className="max-w-64 text-caption text-ink-3">{hint}</span>
            {whichQuestion}
            {send}
          </ManyAnswers>
        ) : (
          <>
            <p
              aria-live="polite"
              className={cn(
                "text-caption text-ink-2",
                small ? "truncate px-3 pt-2" : "line-clamp-2",
              )}
            >
              {small && questions.length < 2 && (
                <span className="font-[600] text-ink">{question.title} </span>
              )}
              {hint}
            </p>
            <div
              className={cn(
                "flex min-w-0 items-center gap-1",
                small ? "px-2 pt-1.5" : "rounded-lg bg-raised p-1.5 shadow-pop",
              )}
            >
              {whichQuestion ||
                (!small && (
                  <h2
                    className="max-w-64 shrink-0 truncate px-2.5 font-[600]"
                    title={question.help ?? question.title}
                  >
                    {question.title}
                  </h2>
                ))}
              {isLong ? (
                <AnswerSheet
                  question={question}
                  held={inHand as string[]}
                  several={!!shown && question.type === "multiselect"}
                  disabled={!current}
                  onChoose={(id) => (id ? choose(byId(id)) : shown ? clear() : setPaint(null))}
                />
              ) : (
                <div
                  role="group"
                  aria-label={question.title}
                  className="scroll-x flex min-w-0 gap-1"
                >
                  {choices.map((choice) => {
                    const isHeld = inHand.includes(choice.value);
                    return (
                      <button
                        key={String(choice.value)}
                        type="button"
                        disabled={!current}
                        aria-pressed={isHeld}
                        onClick={(e) => {
                          choose(choice);
                          if (e.detail) e.currentTarget.blur(); // the keys are for the wall again
                        }}
                        className={cn(
                          "flex h-9 shrink-0 items-center gap-2 rounded-md px-2.5 font-[560] transition-colors pointer-coarse:h-11 pointer-coarse:px-3.5",
                          small && "bg-surface",
                          isHeld
                            ? "bg-accent-soft text-accent-ink ring-1 ring-accent/50"
                            : "hover:bg-hover",
                        )}
                      >
                        {choice.color && <Swatch color={choice.color} />}
                        {choice.name}
                        {!touch && choice.key !== undefined && <Kbd keys={choice.key} />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            <div
              className={cn("flex items-center gap-2", small ? "px-3 pt-2 pb-3" : "justify-end")}
            >
              {small && acceptAll}
              {send}
            </div>
          </>
        )}
      </footer>
      <Sheet open={reading} onOpenChange={setReading} title="Instructions">
        <Markdown className="text-body">{project.instructions}</Markdown>
      </Sheet>
      <ShortcutHelp />
    </main>
  );
}

/** One movement over the wall, from pressing to letting go. */
interface Stroke {
  /** Undone as one step. */
  readonly id: string;
  at: [number, number];
  readonly index: number;
  /** It takes the answer away when it began on an item that has it. */
  readonly add: boolean;
  moved: boolean;
  hold?: ReturnType<typeof setTimeout>;
}

const valuesOf = (tile: Tile, question: Question): unknown[] => {
  const value = answerOf(tile, question.id)?.data.value;
  return Array.isArray(value) ? value : value === undefined ? [] : [value];
};

/** What an item is answered with once a choice was added or taken away; null is no answer. */
function combined(tile: Tile, question: Question, choice: Choice, add: boolean): unknown {
  const before = valuesOf(tile, question);
  if (question.type !== "multiselect") return add ? choice.value : null;
  const id = String(choice.value);
  const next = before.includes(id) === add ? before : toggled(question.options, before, id);
  return next.length ? next : null;
}

function Finished({ sending, projectId }: { sending: boolean; projectId: string }) {
  if (sending) return null;
  return (
    <Empty
      icon={CircleCheck}
      title="Nothing is left to label"
      className="pt-28"
      action={
        <ButtonLink to={`/projects/${projectId}`} variant="primary">
          Go to the project
        </ButtonLink>
      }
    >
      New items wait here when data is added or a reviewer sends work back.
    </Empty>
  );
}
