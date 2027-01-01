/**
 * The real editor on a real example, to try a label schema while it is made. Nothing is saved.
 * Labels stay while the schema changes, as far as they still fit it.
 */
import { Eraser, Maximize2, Minimize2, Shuffle } from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  Suspense,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, type Schemas } from "@/api/client";
import { isCounted, scoreOf, scoreText } from "@/editor/chat/score";
import { SessionProvider, useEditor, useMissing, useSession } from "@/editor/context";
import { EDITORS } from "@/editor/EditorPage";
import { type EditorActions, EditorActionsProvider } from "@/editor/Frame";
import { Classes, ItemQuestions, Relations } from "@/editor/panels";
import { answersIn } from "@/editor/required";
import { EditorSession } from "@/editor/session";
import type { Label, Workspace } from "@/editor/types";
import { cn } from "@/lib/cn";
import { comparisons } from "@/lib/labels";
import { ShortcutScope, useShortcuts } from "@/lib/shortcuts";
import { useOrg } from "@/shell/me";
import { IconButton, MODALITIES, type Modality, Select, Skeleton, TextButton, Waiting } from "@/ui";
import type { LabelSchema, Part, Question } from "./edits";
import { CONVERSATION, JUDGED, STREET } from "./examples";

type ItemView = Schemas["ItemView"];
const CALM = 350; // the example follows a change this long after the last key

const nothing = async () => {};
const actionsFor = (
  trial: EditorActions["trial"],
  onLanes: EditorActions["onLanes"],
): EditorActions => ({
  permissions: [],
  leave: () => {},
  submit: nothing,
  sendBack: nothing,
  skip: nothing,
  claim: nothing,
  takeBack: nothing,
  reload: () => {},
  trial,
  onLanes,
});
/** From this width on the panel stands next to the work, as in the editor. Timelines need more. */
const BESIDE = (modality: Modality): number =>
  ["video", "audio", "pointcloud", "series", "volume"].includes(modality) ? 900 : 700;

type Pick = (part: Part, id: string) => void;

/** An editor that tells which class, relation or mark somebody touched. */
class TrialSession extends EditorSession {
  constructor(
    workspace: Workspace,
    private readonly touched: RefObject<Pick | undefined>,
  ) {
    super(workspace, null, true);
  }

  override pickClass(classId: string): void {
    super.pickClass(classId);
    this.touched.current?.("classes", classId);
  }

  /** Marks with the class that is open next to it, without telling so. */
  follow(classId: string): void {
    super.pickClass(classId);
  }

  override select(ids: Iterable<string>, mode?: "replace" | "toggle" | "add"): void {
    super.select(ids, mode);
    const [one, more] = this.state.selected;
    const label = one && !more ? this.state.labels.get(one) : undefined;
    if (label && label.kind !== "answer")
      this.touched.current?.(label.kind === "relation" ? "relations" : "classes", label.class_id);
  }
}

export function Trial({
  schema,
  modality,
  projects = [],
  open,
  onPick,
  onLanes,
  onModality,
  large = false,
  onLarge,
  className,
}: {
  schema: LabelSchema;
  modality: Modality;
  /** Those that label with it. Their own items are the best examples. */
  projects?: { id: string; name: string }[];
  /** What is open next to it: the class to mark with, or the question to point out. */
  open?: { part: Part; id: string };
  /** Somebody touched a class or a question. */
  onPick?: Pick;
  /** Takes lanes for recordings into the schema, which are set up on the example. */
  onLanes?: EditorActions["onLanes"];
  onModality?: (modality: Modality) => void;
  /** Over everything else. */
  large?: boolean;
  onLarge?: (large: boolean) => void;
  className?: string;
}) {
  const org = useOrg();
  const [from, setFrom] = useState<string | null>(null);
  const [skip, setSkip] = useState(0);
  const box = useRef<HTMLElement>(null);
  const beside = useWider(box, BESIDE(modality));
  const { data: datasets } = api.useQuery("get", "/orgs/{org_id}/datasets", {
    params: { path: { org_id: org.id } },
  });
  const fitting = (datasets ?? []).filter((d) => d.modalities[modality]);
  const needs = useMemo(() => partsFor(schema), [schema]);
  // An item of a project that uses the schema, until somebody wants another one.
  const source = from ?? projects[0]?.id ?? "any";
  const example = (where: { project_id?: string; dataset_id?: string }, enabled: boolean) =>
    [
      "get",
      "/orgs/{org_id}/example-item",
      {
        params: {
          path: { org_id: org.id },
          query: { modality, skip, ...(modality === "chat" && needs), ...where },
        },
      },
      // Links to files hold for a while, and another item would take away what people tried.
      {
        enabled,
        staleTime: 600_000,
        placeholderData: <T,>(before: T | undefined) => before,
      },
    ] as const;
  const inProject = projects.some((p) => p.id === source);
  const own = api.useQuery(...example({ project_id: source }, inProject));
  const elsewhere = !inProject || own.data === null;
  const dataset = fitting.find((d) => d.id === source);
  const other = api.useQuery(...example(dataset ? { dataset_id: dataset.id } : {}, elsewhere));
  const { data: found, isFetching } = elsewhere ? other : own;
  const drawn = { image: STREET, chat: needs.rubric ? JUDGED : CONVERSATION }[modality as string];
  const item = found?.modality === modality ? found : found === null ? (drawn ?? null) : null;
  useShortcuts([
    {
      keys: "alt+t",
      label: "Try it with the keyboard",
      group: "Label schema",
      inFields: true,
      run: () => box.current?.focus(),
    },
  ]);

  const asked = open?.part === "questions" ? open.id : undefined;
  useEffect(() => {
    if (!asked) return;
    // It may be new, and the preview follows a moment later.
    const timer = setTimeout(
      () => box.current?.querySelector(questionIn(asked))?.scrollIntoView({ block: "nearest" }),
      CALM + 100,
    );
    return () => clearTimeout(timer);
  }, [asked]);
  const touch = (target: EventTarget) => {
    const key = target instanceof Element && target.closest<HTMLElement>("[data-question]");
    if (key) onPick?.("questions", key.dataset.question!.split("@")[0]!);
  };

  return (
    <section
      ref={box}
      tabIndex={-1}
      aria-label="Preview"
      data-trial
      onClick={(e) => touch(e.target)}
      onKeyDown={() => {}}
      className={cn(
        "group/trial flex min-h-0 min-w-0 flex-col overflow-hidden bg-ground outline-none",
        className,
      )}
    >
      {asked && (
        <style>{`[data-trial] ${questionIn(asked)} > fieldset{outline:2px solid var(--accent);outline-offset:-2px}`}</style>
      )}
      <header className="flex h-12 shrink-0 items-center gap-1.5 pr-2 pl-4 text-small max-sm:pl-2.5">
        <h2 className="mr-auto font-[620] max-sm:sr-only">Preview</h2>
        {onModality && (
          <Select
            aria-label="Kind of data"
            size="xs"
            className="w-auto"
            value={modality}
            onChange={(next) => {
              setFrom(null);
              setSkip(0);
              onModality(next);
            }}
            options={(Object.keys(MODALITIES) as Modality[]).map((m) => ({
              value: m,
              label: MODALITIES[m].name,
            }))}
          />
        )}
        {fitting.length + projects.length > 1 && (
          <Select
            aria-label="Where the example is from"
            size="xs"
            className="w-auto min-w-0 max-w-48 shrink"
            value={source}
            onChange={(next) => {
              setFrom(next);
              setSkip(0);
            }}
            options={[
              ...projects.map((p) => ({ value: p.id, label: `From ${p.name}` })),
              { value: "any", label: "From any dataset" },
              ...fitting.map((d) => ({ value: d.id, label: `Dataset ${d.name}` })),
            ]}
          />
        )}
        {item && !Object.is(item, drawn) && (
          <IconButton
            icon={Shuffle}
            size="sm"
            label="Another example"
            onClick={() => setSkip(Math.floor(Math.random() * 1000))}
          />
        )}
        {onLarge && (
          <IconButton
            icon={large ? Minimize2 : Maximize2}
            size="sm"
            label={large ? "Make it smaller" : "Make it larger"}
            onClick={() => onLarge(!large)}
          />
        )}
      </header>
      <ShortcutScope value={box}>
        {found === undefined || (isFetching && !item) ? (
          <Waiting>
            <div className="mx-2 flex-1 rounded-md bg-stage" />
            <div className="flex-1 space-y-3 p-4">
              <Skeleton className="w-24" />
              <Skeleton className="w-40" />
              <Skeleton className="w-32" />
            </div>
          </Waiting>
        ) : (
          <Attempt
            key={`${modality} ${item?.id}`}
            schema={schema}
            modality={modality}
            active={open?.part === "classes" ? open.id : undefined}
            onPick={onPick}
            onLanes={onLanes}
            item={item}
            beside={beside}
          />
        )}
      </ShortcutScope>
    </section>
  );
}

/** Finds a question in the preview, also where it is asked about one part of a chat. */
const questionIn = (id: string) => {
  const escaped = CSS.escape(id);
  return `:is([data-question="${escaped}"], [data-question^="${escaped}@"])`;
};

/** Whether a box is at least this wide. */
function useWider(box: RefObject<HTMLElement | null>, width: number): boolean {
  const [wider, setWider] = useState(false);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) =>
      setWider(entry!.contentRect.width >= width && window.innerWidth >= 768),
    );
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, [box, width]);
  return wider;
}

/** What a chat must have, so that no question of the schema is left out. */
function partsFor({ questions = [] }: LabelSchema) {
  const some = (test: (q: Question) => boolean) => questions.some(test);
  const two = some((q) => q.type === "preference" || q.type === "ranking");
  return {
    responses: two ? 2 : some((q) => q.scope === "response") ? 1 : 0,
    context: some((q) => q.scope === "context"),
    rubric: some((q) => q.scope === "criterion") || undefined,
  };
}

const workspaceFor = (schema: LabelSchema, item: ItemView | null): Workspace => ({
  task: { id: "trial", state: "todo", round: 0, batch_name: null, due_at: null },
  project: { id: "trial", name: "", instructions: "", workflow: {} },
  item: item ?? { ...STREET, url: null },
  response_order: [], // as they come
  former_parts: [],
  label_schema: usable(schema),
  work: null,
  annotations: [],
  others: [],
  shown: null,
  returned_because: null,
  comments: [],
});

/** Without what is not finished yet and would confuse an editor. */
function usable(schema: LabelSchema): LabelSchema {
  return {
    ...schema,
    classes: (schema.classes ?? []).flatMap((c) => {
      const kinds = c.kinds.filter((k) => k !== "keypoints" || c.skeleton?.points.length);
      const isDone = kinds.length || !c.kinds.length; // none at all make it a heading
      return isDone ? [{ ...c, name: c.name || "Without a name", kinds }] : [];
    }),
  };
}

/** Whether a label still means something in a changed schema. */
function fits(label: Label, schema: LabelSchema): boolean {
  if (label.kind === "relation") return !!schema.relations?.some((r) => r.id === label.class_id);
  if (label.kind !== "answer") {
    const owner = schema.classes?.find((c) => c.id === label.class_id);
    return !!owner?.kinds.includes(label.kind);
  }
  const question = schema.questions?.find((q) => q.id === label.class_id);
  if (!question) return false;
  const { value } = label.data;
  const options = question.options?.map((o) => o.id) ?? [];
  switch (question.type) {
    case "select":
      return options.includes(value as string);
    case "multiselect":
      return Array.isArray(value) && value.every((v) => options.includes(v));
    case "boolean":
      return typeof value === "boolean";
    case "rating":
    case "number":
      return typeof value === "number";
    case "preference":
      return comparisons(question).includes(value as number);
    case "text":
      return typeof value === "string";
    case "rubric":
      return Array.isArray(value) && value.every((c) => c instanceof Object && "criterion" in c);
    case "ranking":
      return Array.isArray(value) && value.every(Array.isArray);
  }
}

function Attempt({
  schema,
  modality,
  active,
  onPick,
  onLanes,
  item,
  beside,
}: {
  schema: LabelSchema;
  modality: Modality;
  active?: string;
  onPick?: Pick;
  onLanes?: EditorActions["onLanes"];
  item: ItemView | null;
  beside: boolean;
}) {
  const touched = useRef(onPick);
  touched.current = onPick;
  const calm = useCalm(schema);
  const chosen = useDeferredValue(active);
  const [round, setRound] = useState(0);
  const before = useRef<EditorSession | null>(null);
  // Editors read the classes once, when they open. Questions they follow while open.
  const shape = JSON.stringify([calm.classes, calm.relations, calm.part_ms, calm.lanes]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: shape stands for what editors read once
  const session = useMemo(() => {
    const workspace = workspaceFor(calm, item);
    const next = new TrialSession(workspace, touched);
    const last = before.current?.state;
    if (last) {
      const kept = [...last.labels].filter(([, l]) => fits(l, workspace.label_schema));
      const active = workspace.label_schema.classes?.find((c) => c.id === last.activeClass);
      next.store.setState({
        labels: new Map(kept),
        ...(active && { activeClass: active.id }),
      });
    }
    return next;
  }, [shape, item, round]);
  useEffect(() => {
    before.current = session;
    return () => void session.close();
  }, [session]);
  useEffect(() => {
    const { workspace, selected } = session.state;
    const known = workspace.label_schema.classes?.find((c) => c.id === chosen);
    if (known && !known.kinds.length) session.openGroup(known.id);
    // Picking a class changes selected labels too, which nobody asked for here.
    else if (known && !selected.size) session.follow(known.id);
  }, [chosen, session]);
  useEffect(() => {
    const { workspace, labels } = session.state;
    const label_schema = usable(calm);
    if (JSON.stringify(workspace.label_schema) === JSON.stringify(label_schema)) return;
    const kept = [...labels].filter(([, l]) => fits(l, label_schema));
    session.store.setState({
      workspace: { ...workspace, label_schema },
      ...(kept.length < labels.size && { labels: new Map(kept) }),
    });
  }, [calm, session]);

  const actions = useMemo(
    () => actionsFor(beside ? "beside" : "stacked", onLanes),
    [beside, onLanes],
  );
  const Editor = EDITORS[modality];
  return (
    <SessionProvider session={session}>
      <EditorActionsProvider value={actions}>
        <div
          className={cn(
            "min-h-0 flex-1",
            beside ? "[&_aside]:w-68" : "sm:[&>div>div:has(+aside)]:h-[62%]",
          )}
          key={`${shape} ${round}`}
        >
          {item ? (
            <Suspense
              fallback={
                <Waiting>
                  <Skeleton className="size-full rounded-none" />
                </Waiting>
              }
            >
              <Editor />
            </Suspense>
          ) : (
            <PanelOnly modality={modality} />
          )}
        </div>
        <Left
          startOver={() => {
            before.current = null;
            setRound(round + 1);
          }}
        />
      </EditorActionsProvider>
    </SessionProvider>
  );
}

/** A value that waits until it stops changing. */
function useCalm<T>(value: T): T {
  const [calm, setCalm] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setCalm(value), CALM);
    return () => clearTimeout(timer);
  }, [value]);
  return calm;
}

function PanelOnly({ modality }: { modality: Modality }) {
  return (
    <div className="mx-2 h-[calc(100%-0.5rem)] overflow-y-auto rounded-md bg-surface text-small">
      <p className="px-4 py-3 text-pretty text-ink-2">
        There is no {ONE[modality]} to try it on yet. Add one to a dataset to mark things here too.
      </p>
      <ItemQuestions />
      <Classes />
      <Relations />
    </div>
  );
}
const ONE: Record<Modality, string> = {
  image: "image",
  video: "video",
  audio: "recording",
  text: "text",
  document: "document",
  chat: "conversation",
  pointcloud: "point cloud",
  series: "time series",
  volume: "medical image",
};

/** What an annotator would still have to do, and the score so far. */
function Left({ startOver }: { startOver: () => void }) {
  const session = useSession();
  const missing = useMissing();
  const labels = useEditor((s) => s.labels);
  const { questions, classes } = useEditor((s) => s.workspace.label_schema);
  const scores = useMemo(() => {
    const answers = answersIn(labels);
    // Questions about parts of a chat show their score where they stand.
    const criteria = (questions ?? [])
      .filter((q) => (q.scope ?? "item") === "item")
      .map((question) => ({ key: question.id, question }))
      .filter(isCounted);
    return [...new Set(criteria.map((a) => a.question.group!))].flatMap((group) => {
      const score = scoreOf(
        criteria.filter((a) => a.question.group === group),
        answers,
      );
      return score ? [`${group}: ${scoreText(score)}`] : [];
    });
  }, [labels, questions]);
  const parts: ReactNode[] = [...scores];
  if (missing.length) {
    parts.push(
      <TextButton
        key="missing"
        title={missing.map((m) => m.message).join("\n")}
        onClick={() => session.store.setState({ attempted: true })}
      >
        {missing.length} left to fill in
      </TextButton>,
    );
  } else if (labels.size) parts.push("Nothing is missing");
  return (
    <footer className="flex h-9 shrink-0 items-center gap-2 pr-1.5 pl-4 text-caption text-ink-3">
      <p className="num flex min-w-0 flex-1 gap-3 truncate" data-trial-status>
        {parts.length ? (
          parts.map((part, i) => <span key={i}>{part}</span>)
        ) : (
          <span>
            {questions?.length || classes?.length
              ? "What you do here is not saved"
              : "Classes and questions appear here as soon as you add them"}
          </span>
        )}
      </p>
      {labels.size > 0 && (
        <IconButton icon={Eraser} size="xs" label="Start over" onClick={startOver} />
      )}
    </footer>
  );
}
