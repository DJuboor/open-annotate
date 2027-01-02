/**
 * Everything that models can do for the open task, behind one button: find everything, find what
 * looks like the selected label, or ask a connected model. The same in every editor.
 */
import { LoaderCircle, type LucideIcon, Sparkles } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { api, http, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { listed } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { useProjectQuery } from "@/shell/project";
import { ReadAs } from "@/shell/Sentences";
import {
  Button,
  CopyButton,
  IconButton,
  Info,
  Kbd,
  Markdown,
  messageOf,
  Notice,
  Popover,
  Segmented,
  Select,
  Swatch,
  Textarea,
} from "@/ui";
import type { Projection } from "../canvas/board";
import { useClasses, useEditor, useSession } from "../context";
import { useEditorActions } from "../Frame";
import { type Label, newId, type Question } from "../types";
import { Finding } from "../WorkBar";
import { aboutTime, type Finder, useFinder } from "./finder";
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

export interface Where {
  place?: () => Place;
  part?: Part;
  /** The picture on the screen, where the item has many of them that share their labels. */
  picture?: () => Projection;
}

/** Something else that a model can do in this editor. */
export interface Help {
  icon: LucideIcon;
  label: string;
  /** What it does, where the label does not say all of it. */
  about?: string;
  keys?: string;
  isOn?: boolean;
  run: () => void;
}

const isRubric = (question: Question) => question.type === "rubric";

function useOffers(): Offer[] {
  const { item, label_schema } = useEditor((s) => s.workspace);
  const models = useModels();
  return useMemo(
    () => offersFor(models, item.modality, label_schema),
    [models, item.modality, label_schema],
  );
}

/** The button. With only one thing to choose from, it does that at once. */
export function Models({
  finder,
  helps = [],
  look = "tool",
  ...where
}: Where & {
  /** What finds everything here. null where nothing can. */
  finder: Finder | null;
  helps?: (Help | null)[];
  /** Among the tools, or beside questions, where it says what it is. */
  look?: "tool" | "button";
}) {
  const readOnly = useEditor((s) => s.readOnly);
  const offers = useOffers();
  const [isOpen, setOpen] = useState(false);
  const [isAsking, setAsking] = useState(false);
  const [key, setKey] = useState(last.offer);
  const offer = offers.find((o) => o.key === key) ?? offers[0];
  const whole = useFinder(undefined, offer?.follows ? offer.modelId : null);
  const name = finder?.name ?? "Ask a model";
  useShortcuts(
    [
      {
        keys: "shift+g",
        label: name,
        group: "Editing",
        run: () => (finder ? finder.run() : setOpen(true)),
      },
    ],
    !readOnly && (!!finder || offers.length > 0),
  );
  const all: Help[] = [
    ...(finder
      ? [
          {
            icon: Sparkles,
            label: finder.name,
            about: aboutOf(finder),
            keys: "shift+g",
            run: finder.run,
          },
        ]
      : []),
    ...helps.filter((help) => help !== null),
  ];
  const isBusy = isAsking || !!finder?.isBusy || !!whole?.isBusy;
  if (readOnly || (!all.length && !offer)) return null;
  const [one, ...others] = all;
  const looks = {
    icon: isBusy ? LoaderCircle : one && !others.length && !offer ? one.icon : Sparkles,
    className: cn(isBusy && "[&_svg]:animate-spin"),
    size: "md",
  } as const;
  if (one && !others.length && !offer)
    return (
      <IconButton
        {...looks}
        side="right"
        label={one.label}
        keys={one.keys}
        pressed={one.isOn}
        disabled={isBusy}
        onClick={one.run}
      />
    );
  const label = all.length ? "Models" : "Ask a model";
  return (
    <Popover
      open={isOpen}
      onOpenChange={setOpen}
      side={look === "tool" ? "right" : "bottom"}
      align={look === "tool" ? "start" : "end"}
      className="w-72 space-y-4"
      trigger={
        look === "tool" ? (
          <IconButton
            {...looks}
            side="right"
            label={label}
            keys={all.length ? undefined : "shift+g"}
          />
        ) : (
          <Button size="sm" variant="ghost" icon={Sparkles} loading={isBusy}>
            {label}
          </Button>
        )
      }
    >
      {all.map(({ icon, label, about, keys, isOn, run }) => (
        <div key={label} className="flex items-center gap-1">
          <Button
            size="sm"
            icon={icon}
            className="min-w-0 flex-1 justify-start"
            aria-pressed={isOn}
            disabled={icon === Sparkles && finder?.isBusy}
            onClick={() => {
              setOpen(false);
              run();
            }}
          >
            <span className="flex-1 text-left">{label}</span>
            {keys && <Kbd keys={keys} className="pointer-coarse:hidden" />}
          </Button>
          <Info>{about}</Info>
        </div>
      ))}
      {offer && (
        <div className={cn("space-y-3", all.length > 0 && "border-t pt-4")}>
          <AskModel
            offers={offers}
            offer={offer}
            onOffer={setKey}
            whole={whole}
            {...where}
            onBusy={setAsking}
            onDone={() => setOpen(false)}
            onProblem={() => setOpen(true)}
          />
        </div>
      )}
    </Popover>
  );
}

const aboutOf = ({ about, looks, limits, unknown }: Finder): string =>
  [
    about,
    looks && `It looks at ${looks} pictures a second.`,
    unknown.length > 0 && `It does not know ${listed(unknown)}.`,
    limits,
  ]
    .filter(Boolean)
    .join(" ");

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
  onBusy,
  onDone,
  onProblem,
}: Where & {
  offers: Offer[];
  offer: Offer;
  onOffer: (key: string) => void;
  /** Looks through the whole video with this model, when it can. */
  whole: Finder | null;
  onBusy: (isBusy: boolean) => void;
  /** It added labels, and there is nothing to read. */
  onDone: () => void;
  onProblem: () => void;
}) {
  const session = useSession();
  const [span, setSpan] = useState(last.span);
  const [scope, setScope] = useState(last.scope);
  const [words, setWords] = useState(last.words);
  const [isBusy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ tone: "info" | "bad"; text: string } | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const asking = useRef<AbortController | null>(null);
  useEffect(() => () => asking.current?.abort(), []);
  useEffect(() => onBusy(isBusy), [isBusy, onBusy]);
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
        if (!data!.text) onDone(); // the bar says how many there are
      } else if (!data!.text) {
        const nothing = offer.task === "classify" ? "Nothing new" : "Nothing found";
        setProblem({
          tone: "info",
          text: found.length ? "Nothing new" : nothing,
        });
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      setProblem({ tone: "bad", text: messageOf(error) });
      onProblem();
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
    <>
      <div className="flex items-center gap-1">
        {offers.length > 1 ? (
          <Select
            aria-label="Model"
            size="sm"
            className="min-w-0 flex-1"
            value={offer.key}
            onChange={onOffer}
            disabled={whole?.isBusy}
            options={offers.map((o) => ({ value: o.key, label: o.name, description: o.does }))}
          />
        ) : (
          <p className="truncate font-medium">{offer.name}</p>
        )}
        <Info>
          {offer.does}.{part && " This picture is large, so it gets what is on the screen."}
        </Info>
      </div>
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
        <LookThrough finder={whole} />
      ) : (
        <Button size="sm" className="w-full" loading={isBusy} disabled={!canAsk} onClick={ask}>
          Ask
        </Button>
      )}
    </>
  );
}

/** A connected model goes through the whole video, while people go on. */
function LookThrough({ finder }: { finder: Finder }) {
  const { name, seconds, progress, isBusy, message, run } = finder;
  return (
    <>
      {progress === null ? (
        <div className="flex items-center gap-1">
          <Button
            size="sm"
            className="min-w-0 flex-1"
            icon={Sparkles}
            loading={isBusy}
            onClick={run}
          >
            {name}
          </Button>
          <Info>{aboutOf(finder)}</Info>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <Finding finder={finder} />
        </div>
      )}
      {seconds !== null && <p className="text-caption text-ink-3">{aboutTime(seconds)}</p>}
      {message && <Notice tone={message.tone}>{message.text}</Notice>}
    </>
  );
}
