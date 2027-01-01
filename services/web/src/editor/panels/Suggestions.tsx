/** Labels that a model made: how many are left to check, and asking a model for more. */
import { Check, LoaderCircle, MessageCircleQuestionMark, Sparkles, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { api, http, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { useProjectQuery } from "@/shell/project";
import { ReadAs } from "@/shell/Sentences";
import {
  Button,
  CopyButton,
  IconButton,
  Kbd,
  Markdown,
  messageOf,
  Notice,
  Popover,
  Segmented,
  Select,
  Swatch,
  Textarea,
  Tooltip,
} from "@/ui";
import type { Projection } from "../canvas/board";
import { useClasses, useEditor, useSession } from "../context";
import { useEditorActions } from "../Frame";
import { say } from "../say";
import { isSuggestion, type Label, newId, type Question } from "../types";
import { FindAll, type Finder, useFinder } from "./FindAll";
import { isKnown, madeIn, type Offer, offersFor, seenIn } from "./suggest";

/** Where somebody is in the item, for models that look at only one page or a part of a recording. */
type Place = Pick<Schemas["Prompt"], "frame" | "page" | "start_ms" | "end_ms">;

/** What was asked last, because the next task mostly needs the same. */
const last = {
  offer: "",
  scope: "all" as "all" | "one",
  words: "",
  span: "whole" as "whole" | "frame",
};

/** The part on the screen, of a picture too large for a model. */
type Part = () => NonNullable<Schemas["PredictIn"]["part"]>;

interface Where {
  place?: () => Place;
  part?: Part;
  /** The picture on the screen, where the item has many of them that share their labels. */
  picture?: () => Projection;
  /** What finds everything here, where that is not the built-in model. */
  finder?: Finder | null;
}

const isRubric = (question: Question) => question.type === "rubric";

export function Suggestions(where: Where) {
  const session = useSession();
  const labels = useEditor((s) => s.labels);
  const ordering = useOrdering();
  const readOnly = useEditor((s) => s.readOnly);
  const offers = useOffers();
  const builtIn = useFinder(where.part);
  const finder = where.finder ?? builtIn;
  const [key, setKey] = useState(last.offer);
  const offer = offers.find((o) => o.key === key) ?? offers[0];
  const whole = useFinder(undefined, offer?.follows ? offer.modelId : null);
  const isReview = session.stage === "review";
  const rubric = useEditor((s) => s.workspace.label_schema.questions?.find(isRubric)?.id);
  const open = useMemo(
    () =>
      [...labels.values()].filter(
        // A reviewer looks at every answer anyway, and the criteria of a rubric are taken one by one.
        (l) =>
          isSuggestion(l) &&
          !(l.kind === "answer" && (isReview || l.class_id === rubric)) &&
          !(l.kind === "relation" && ordering.has(l.class_id)),
      ),
    [labels, isReview, rubric, ordering],
  );
  const ids = open.map((l) => l.id);
  const confirmAll = () => {
    const order = [...labels.values()].filter(
      (l) => l.kind === "relation" && ordering.has(l.class_id),
    );
    session.confirm([...ids, ...order.map((l) => l.id)]);
    say(session, `Kept ${plural(ids.length, "suggestion")} as right`, { undo: true });
  };
  const removeAll = () => {
    session.remove(ids);
    say(session, `Removed ${plural(ids.length, "suggestion")}`, { undo: true });
  };
  const hasPlaces = open.some((l) => l.kind !== "answer" && l.kind !== "relation");
  useShortcuts(
    [
      {
        keys: "shift+enter",
        label: "All suggestions are right",
        group: "Editing",
        run: confirmAll,
      },
      {
        keys: "shift+backspace",
        label: "Remove all suggestions",
        group: "Editing",
        run: removeAll,
      },
    ],
    !readOnly && hasPlaces,
  );
  if (readOnly || (!open.length && !offers.length && !finder)) return null;
  const isEmpty = ![...labels.values()].some((l) => l.kind !== "answer");
  const ask = offer && (
    <AskModel
      offers={offers}
      offer={offer}
      onOffer={setKey}
      whole={whole}
      {...where}
      isSmall={open.length > 0}
      isOther={!!finder}
    />
  );
  if (!open.length) {
    return (
      <div className="flex min-h-12 shrink-0 items-start gap-2 border-b py-2.5 pr-2.5 pl-3.5 in-data-[size=peek]:pt-0.5">
        {finder && <FindAll finder={finder} look={isEmpty ? "full" : "small"} />}
        {ask}
      </div>
    );
  }
  return (
    <div className="shrink-0 space-y-2 border-b py-2.5 pr-2.5 pl-3.5">
      <div className="flex items-center gap-1.5">
        <span className="num min-w-0 flex-1 text-ink-2">
          {plural(open.length, "suggestion")} to check
        </span>
        {finder && finder.progress === null && <FindAll finder={finder} look="icon" />}
        {ask}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Tooltip content="Keep them as your labels" keys={hasPlaces ? "shift+enter" : undefined}>
          <Button size="xs" onClick={confirmAll}>
            All are right
          </Button>
        </Tooltip>
        <Tooltip content="Begin without them" keys={hasPlaces ? "shift+backspace" : undefined}>
          <Button size="xs" onClick={removeAll}>
            Remove all
          </Button>
        </Tooltip>
        {hasPlaces && (
          <Tooltip content="Enter says that the selected one is right, Backspace removes it. Both go to the next one.">
            <span className="ml-auto flex items-center gap-1 text-ink-3 pointer-coarse:hidden">
              <Kbd keys="enter" />
              <Check aria-label="right" className="size-3.5" />
              <Kbd keys="backspace" className="ml-1.5" />
              <X aria-label="wrong" className="size-3.5" />
            </span>
          </Tooltip>
        )}
      </div>
      {finder && finder.progress !== null && <FindAll finder={finder} look="icon" />}
    </div>
  );
}

function useOffers(): Offer[] {
  const { item, label_schema } = useEditor((s) => s.workspace);
  const models = useModels();
  return useMemo(
    () => offersFor(models, item.modality, label_schema),
    [models, item.modality, label_schema],
  );
}

/** The relations that only say how things follow each other, which shows at the things. */
function useOrdering(): ReadonlySet<string> {
  const { relations } = useEditor((s) => s.workspace.label_schema);
  return useMemo(
    () => new Set(relations?.filter((r) => r.means !== "link").map((r) => r.id)),
    [relations],
  );
}

/** The models that can be asked about the open task. */
export function useModels(): readonly Schemas["ModelOut"][] {
  const { permissions, trial } = useEditorActions();
  const readOnly = useEditor((s) => s.readOnly);
  const { project } = useEditor((s) => s.workspace);
  const { data: detail } = useProjectQuery(trial ? undefined : project.id);
  const { data: models } = api.useQuery(
    "get",
    "/orgs/{org_id}/models",
    { params: { path: { org_id: detail?.org_id ?? "" } } },
    {
      enabled: !readOnly && permissions.includes("task.annotate") && !!detail,
      staleTime: 60_000,
      retry: false,
    },
  );
  return models ?? NONE;
}
const NONE: readonly Schemas["ModelOut"][] = [];

function AskModel({
  offers,
  offer,
  onOffer,
  whole,
  place,
  part,
  picture,
  isSmall,
  isOther,
}: Where & {
  offers: Offer[];
  offer: Offer;
  onOffer: (key: string) => void;
  /** Looks through the whole video with this model, when it can. */
  whole: Finder | null;
  isSmall: boolean;
  /** The built-in finder has its own button, and the shortcut. */
  isOther: boolean;
}) {
  const session = useSession();
  const [isOpen, setOpen] = useState(false);
  const [span, setSpan] = useState(last.span);
  const [scope, setScope] = useState(last.scope);
  const [words, setWords] = useState(last.words);
  const [isBusy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ tone: "info" | "bad"; text: string } | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const asking = useRef<AbortController | null>(null);
  useEffect(() => () => asking.current?.abort(), []);
  useShortcuts(
    [{ keys: "shift+g", label: "Ask a model", group: "Editing", run: () => setOpen(true) }],
    !isOther,
  );
  const classes = useClasses();
  const questions = useEditor((s) => s.workspace.label_schema.questions);
  const active = classes.get(useEditor((s) => s.activeClass) ?? "");
  const markable = [...classes.values()].filter((c) => c.kinds.length).length;
  const canDoActive = !!active && offer.classIds.includes(active.id);
  const names = (scope === "one" && canDoActive ? [active.id] : offer.classIds).flatMap((id) => {
    const { words, name = "" } = classes.get(id) ?? {};
    return words?.length ? words : [name];
  });
  const isWhole = whole !== null && span === "whole";
  const canAsk = !isBusy && (offer.task !== "chat" || words.trim() !== "");

  const ask = async () => {
    if (!canAsk) return;
    Object.assign(last, { offer: offer.key, scope, words });
    const here = picture?.(); // the video may go on until the answer is there
    const controller = new AbortController();
    asking.current = controller;
    setBusy(true);
    setProblem(null);
    setSaid(null);
    try {
      const { data } = await http.POST("/tasks/{task_id}/predict", {
        params: { path: { task_id: session.state.workspace.task.id } },
        body: {
          model_connection_id: offer.modelId,
          task: offer.task,
          class_ids:
            scope === "one" && canDoActive
              ? [active.id]
              : offer.task === "classify" && questions?.some(isRubric)
                ? questions.filter((q) => !isRubric(q)).map((q) => q.id)
                : [],
          prompt: { points: [], ...place?.(), text: (offer.words && words.trim()) || null },
          part: part?.(),
        },
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const labels = here ? seenIn(here, session.state.labels) : session.state.labels;
      const found = data!.annotations as unknown as Label[];
      const fresh = found.filter((l) => !isKnown(l, labels));
      session.change((draft) => {
        for (const label of here ? fresh.map((l) => madeIn(here, l)) : fresh)
          draft.put({ ...label, id: newId(), source: "model", edited: false } as Label);
      });
      if (data!.text) setSaid(data!.text);
      if (fresh.length) {
        if (!data!.text) setOpen(false); // how many there are is written next to the button
      } else if (!data!.text) {
        const nothing = offer.task === "classify" ? "It answered nothing new" : "It found nothing";
        setProblem({
          tone: "info",
          text: found.length ? "Everything it found is labeled already" : nothing,
        });
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      setProblem({ tone: "bad", text: messageOf(error) });
      setOpen(true);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    void ask();
  };

  return (
    <Popover
      open={isOpen}
      onOpenChange={setOpen}
      align={isSmall ? "end" : "start"}
      className="w-72 space-y-3"
      trigger={
        isSmall || isOther ? (
          <IconButton
            icon={
              isBusy || whole?.isBusy
                ? LoaderCircle
                : isOther
                  ? MessageCircleQuestionMark
                  : Sparkles
            }
            label={isOther ? "Ask another model" : "Ask a model"}
            keys={isOther ? undefined : "shift+g"}
            size="xs"
            className={cn((isBusy || whole?.isBusy) && "[&_svg]:animate-spin")}
          />
        ) : (
          <Button size="xs" icon={Sparkles} loading={isBusy || whole?.isBusy}>
            Ask a model
          </Button>
        )
      }
    >
      {offers.length > 1 ? (
        <Select
          aria-label="Model"
          size="sm"
          className="w-full"
          value={offer.key}
          onChange={onOffer}
          disabled={whole?.isBusy}
          options={offers.map((o) => ({ value: o.key, label: o.name, description: o.does }))}
        />
      ) : (
        <p className="truncate font-medium">{offer.name}</p>
      )}
      <p className="text-caption text-ink-3">
        {offer.does}.
        {part && " This picture is too large for it, so it gets what is on the screen."}
      </p>
      {whole && (
        <Segmented
          aria-label="How much of the video"
          className="flex w-full"
          value={span}
          onChange={(value) => {
            last.span = value;
            setSpan(value);
          }}
          options={[
            { value: "whole", label: "Whole video" },
            { value: "frame", label: "This frame" },
          ]}
        />
      )}
      {canDoActive && !isWhole && (
        <Segmented
          aria-label="Classes"
          className="flex w-full"
          value={scope}
          onChange={setScope}
          options={[
            {
              value: "all",
              label:
                offer.classIds.length < markable
                  ? `${offer.classIds.length} of ${markable} classes`
                  : "All classes",
            },
            {
              value: "one",
              label: (
                <>
                  <Swatch color={active.color} />
                  <span className="max-w-24 truncate">{active.name}</span>
                </>
              ),
            },
          ]}
        />
      )}
      <ReadAs words={names} by={offer.sentences} className="text-caption" />
      {offer.words && (
        <Textarea
          aria-label={offer.words}
          placeholder={offer.words}
          rows={2}
          maxLength={2000}
          value={words}
          onChange={(e) => setWords(e.target.value)}
          onKeyDown={onKeyDown}
        />
      )}
      {said && (
        <div className="max-h-64 space-y-2 overflow-y-auto rounded-sm bg-hover p-3">
          <Markdown>{said}</Markdown>
          <CopyButton text={said} size="xs" />
        </div>
      )}
      {problem && <Notice tone={problem.tone}>{problem.text}</Notice>}
      {isWhole ? (
        <FindAll finder={whole} look="full" isConnected />
      ) : (
        <Button size="sm" className="w-full" loading={isBusy} disabled={!canAsk} onClick={ask}>
          Ask
        </Button>
      )}
    </Popover>
  );
}
