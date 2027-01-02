/**
 * Conversations, responses to compare or grade, and what agents did. The texts are for reading,
 * and everything that is asked about them stands on one card beside them.
 */
import { Files } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { IconButton, loadMarkdown, Sheet, TextButton, Tooltip } from "@/ui";
import { useEditor, useProblems, useSession } from "../context";
import { EditorFrame, useSmall } from "../Frame";
import { Card, Compare, Marks, Suggestions } from "../panels";
import { TalkEditor } from "../talk/TalkEditor";
import { ThumbBar } from "../text/ThumbBar";
import {
  AnswerSheet,
  COLUMNS,
  Sheet as Questions,
  useBlocks,
  WIDTH_FOR_CRITERIA,
  WIDTHS,
} from "./AnswerSheet";
import { ClipBar, ClipKeys, Clips } from "./Clips";
import { Comparison, isNarrow } from "./Comparison";
import { Conversation } from "./Conversation";
import {
  asShown,
  clipsIn,
  comparedIn,
  documentsIn,
  isShort,
  namesIn,
  needsList,
  partsOf,
  readContent,
  stepsOf,
} from "./content";
import { type Chat, ChatProvider, useLabeling } from "./context";
import { Flow } from "./flow";
import { Keys, LabelDetails, useQuote, useTextChanges } from "./keys";
import { disputed, useOthers } from "./others";
import { ReadingBar, TextMenu, TextSwitch } from "./ReadingBar";
import { ReferenceBeside, Sources } from "./Sources";
import { StepList } from "./StepList";
import { Together } from "./together";

loadMarkdown();

/** Something people switch once and expect to find that way in the next task. */
export function useKept(name: string, usual: boolean): [boolean, (on: boolean) => void] {
  const key = `oa-chat-${name}`;
  const [on, setOn] = useState(() => {
    const kept = localStorage.getItem(key);
    return kept === null ? usual : kept === "1";
  });
  const set = (on: boolean) => {
    localStorage.setItem(key, on ? "1" : "0");
    setOn(on);
  };
  return [on, set];
}

/** The size of an element, as a ref to put on it. */
export function useWidth(): [(element: HTMLElement | null) => void, number] {
  const [width, setWidth] = useState(0);
  const ref = useCallback((element: HTMLElement | null) => {
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

export default function ChatEditor() {
  const talks = useEditor((s) => !!s.workspace.project.workflow.talk);
  return talks ? <TalkEditor /> : <GivenChat />;
}

/** Nobody can judge the end of a line of code that is cut off at the edge of a column. */
export const WRAPPED = "[&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere]";
/** Pixels of a phone's sheet around the question that it shows. */
export const AROUND = 36;
/** With less room for the texts, the list of steps opens when somebody wants it. */
const ROOM_FOR_LIST = 880;
const LIST = 280; // pixels
/** From here on a reference has its place beside the conversation. */
const ROOM_FOR_REFERENCE = 840;

/** A chat that is there already, to read and judge. */
function GivenChat() {
  const session = useSession();
  const {
    item,
    response_order,
    label_schema: schema,
    others: sets,
  } = useEditor((s) => s.workspace);
  const marking = !!schema.classes?.length;
  const small = useSmall();
  const [base, clips] = useMemo(() => {
    const given = readContent(item.content);
    const order = asShown(given.responses, response_order);
    const questions = schema.questions ?? [];
    const parts = partsOf(given, order, questions);
    // Criteria that are asked about stand on the sheet, and not once more among the documents.
    const isAsked = parts.some((p) => p.questions.some((a) => a.criterion));
    const content = isAsked ? { ...given, rubric: [] } : given;
    const clips = clipsIn(order);
    const asked = parts.filter((p) => p.questions.length && p.id !== "item");
    const texts = parts.filter((p) =>
      p.id.startsWith(order.length > 1 ? "responses/" : "messages/"),
    );
    const flow = new Flow(
      session,
      parts,
      asked.length ? asked : texts.length ? texts : parts,
      comparedIn(content, order),
    );
    return [
      { content, order, questions, names: namesIn(content.messages), flow },
      clips && { clips, together: new Together(clips.map((c) => c.id)) },
    ] as const;
  }, [item, response_order, schema, session]);
  const { flow, content, order } = base;
  flow.ticks = !small && order.length > 1 && order.length <= COLUMNS;

  const [formatted, setFormatted] = useKept("formatted", true);
  const [comparing, setComparing] = useState(false);
  const [beside, setBeside] = useKept("documents", true);
  const showSources = useRef(setBeside);
  showSources.current = setBeside;
  const sources = documentsIn(content);
  const chat: Chat = useMemo(() => ({ ...base, formatted, marking }), [base, formatted, marking]);
  const [ref, width] = useWidth();
  const changes = useTextChanges();
  const labeling = useLabeling();

  const others = useOthers();
  const differing = useMemo(
    () =>
      disputed(
        others,
        flow.parts.flatMap((p) => p.questions),
      ),
    [others, flow],
  );
  // Somebody who goes to a document wants to see it.
  useEffect(
    () =>
      flow.store.subscribe((now, before) => {
        if (now.move !== before.move && now.part.startsWith("context/")) showSources.current(true);
      }),
    [flow],
  );
  useShortcuts(
    [
      {
        keys: "o",
        label: "Show or hide the documents",
        group: "Reading",
        run: () => setBeside(!beside),
      },
    ],
    sources > 0,
  );

  const compares = order.length > 1 && !clips;
  const narrow = small || (width > 0 && isNarrow(width));
  const wide = width >= 900;
  const reading = useStore(flow.store, (f) => f.documents);
  const documents = sources > 0 && (narrow ? reading : beside);
  const left = documents && wide ? Math.max(340, Math.min(480, width * 0.34)) : 0;

  const isLong = !compares && !clips && needsList(content);
  const isListed = isLong && width - left >= ROOM_FOR_LIST;
  const [listing, setListing] = useState(false);
  const openList = isLong && !isListed ? () => setListing(true) : undefined;
  // Whoever chose a step wants to read it.
  useEffect(
    () => flow.store.subscribe((now, before) => now.move !== before.move && setListing(false)),
    [flow],
  );

  // Submitting goes to the question that its message names.
  const reminded = useEditor((s) => s.reminded);
  const [missing] = useProblems();
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when somebody submits, not when problems change
  useEffect(() => {
    if (reminded && missing && !missing.annotation_id) flow.goToQuestion(missing.field);
  }, [reminded, flow]);

  const [tall, setTall] = useState(100); // pixels of the question that is asked, on a phone

  const asks = (kind: string) =>
    flow.parts.filter((p) => p.id.startsWith(kind) && p.questions.length).length;
  const columns = [asks("responses/"), asks("context/")].filter((n) => n <= COLUMNS);
  const hasCriteria =
    schema.questions?.some((q) => q.type === "rubric") ||
    flow.parts.some((p) => p.questions.some((a) => a.criterion));
  const hasPanel = flow.parts.some((p) => p.questions.length) || marking || others.size > 0;
  const looks = {
    onFormatted: () => setFormatted(!formatted),
    comparing: compares ? comparing : undefined,
    onComparing: () => setComparing(!comparing),
  };
  const hasReference = isShort(content);
  const isInline = small || !hasPanel; // the texts have what stands beside them elsewhere
  const isBeside =
    !isInline &&
    hasReference &&
    !compares &&
    !clips &&
    width - left - (isListed ? LIST : 0) >= ROOM_FOR_REFERENCE;
  const several = sets.filter((s) => s.stage === "annotate").length > 1;
  const agreement =
    differing.size > 0 ? (
      <Tooltip content="Next question people disagree on" keys="shift+n">
        <TextButton onClick={() => flow.nextOf(differing)}>Go to what differs</TextButton>
      </Tooltip>
    ) : (
      several && !marking && <span className="text-ink-3 text-small">They agree</span>
    );

  return (
    <ChatProvider value={chat}>
      <EditorFrame
        panelWidth={hasCriteria ? WIDTH_FOR_CRITERIA : WIDTHS[Math.max(1, ...columns)]}
        finishesInPanel
        peek={Math.min(tall + AROUND, window.innerHeight * 0.42)}
        thumb={(openPanel) =>
          marking && labeling ? (
            <ThumbBar onDetails={openPanel} />
          ) : clips ? (
            <ClipBar {...clips} small />
          ) : (
            <ReadingBar steps={asks("messages/") > 0} onList={openList} {...looks} />
          )
        }
        bar={
          <>
            {sources > 0 && !narrow && (
              <IconButton
                icon={Files}
                label={beside ? "Hide the documents" : "Show the documents"}
                keys="o"
                pressed={beside}
                onClick={() => setBeside(!beside)}
              />
            )}
            {!clips && !small && <TextMenu {...looks} />}
          </>
        }
        panel={
          hasPanel && (
            <>
              {!small && hasReference && width > 0 && !isBeside && (
                <Card className="shrink-0 px-4 py-2.5">
                  <ReferenceBeside />
                </Card>
              )}
              {!small && <Compare actions={agreement} />}
              {marking && !small && <Marked flow={flow} digits={labeling} />}
              <Questions>
                {marking && <LabelDetails />}
                <Asked onList={openList} onTall={small ? setTall : undefined} />
              </Questions>
              {small && <Suggestions />}
              {small && <Compare actions={agreement} />}
              {marking && small && <Marked flow={flow} digits={labeling} />}
            </>
          )
        }
      >
        <Keys key={changes} differing={differing} />
        {clips && <ClipKeys key={`clips ${changes}`} {...clips} />}
        <div
          ref={ref}
          data-chat
          className={cn(
            // Exact characters: no joined "==" and no "x" that turns into a times sign.
            "flex h-full bg-canvas [font-feature-settings:'calt'_0] [font-variant-ligatures:none]",
            WRAPPED,
            !wide && "flex-col",
          )}
          data-layout={clips ? "clips" : compares ? "responses" : "conversation"}
        >
          {width > 0 && (
            <>
              {narrow && !small && (compares || sources > 0) && (
                <div className="flex shrink-0 justify-center border-b px-4 py-2">
                  <TextSwitch />
                </div>
              )}
              {documents && (
                <div
                  className={cn(
                    "flex shrink-0",
                    narrow ? "min-h-0 flex-1" : wide ? "border-r" : "h-[42%] border-b",
                  )}
                  style={left ? { width: left } : undefined}
                >
                  <Sources className="flex-1" />
                </div>
              )}
              {isListed && (
                <StepList className="shrink-0 border-r bg-surface" style={{ width: LIST }} />
              )}
              <div
                className={cn(
                  "flex min-h-0 min-w-0 flex-1 flex-col",
                  narrow && documents && "hidden",
                )}
              >
                {!hasPanel && <Suggestions />}
                {clips ? (
                  <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
                    <Clips {...clips} narrow={narrow} reference={isInline} />
                  </div>
                ) : compares ? (
                  <Comparison
                    width={width - left}
                    isBeside={left > 0}
                    comparing={comparing}
                    reference={isInline}
                  />
                ) : (
                  <Conversation reference={isInline ? "inline" : isBeside ? "beside" : null} />
                )}
              </div>
            </>
          )}
        </div>
        {isLong && (
          <Sheet
            open={listing}
            onOpenChange={setListing}
            title={plural(stepsOf(content.messages).length, "step")}
          >
            <StepList className="h-full" />
          </Sheet>
        )}
      </EditorFrame>
    </ChatProvider>
  );
}

function Asked({ onList, onTall }: { onList?: () => void; onTall?: (pixels: number) => void }) {
  return <AnswerSheet blocks={useBlocks(onList)} onTall={onTall} />;
}

/** The labels on words, and the links between them. */
function Marked({ flow, digits }: { flow: Flow; digits: boolean }) {
  const quote = useQuote();
  return (
    <Marks
      digits={digits}
      describe={quote}
      onPick={(label) => {
        if (label.kind !== "span" || !label.data.target) return;
        flow.goTo(label.data.target);
        flow.session.select([label.id]);
      }}
    />
  );
}
