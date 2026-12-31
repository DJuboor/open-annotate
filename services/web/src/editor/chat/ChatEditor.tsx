/** Conversations, responses to compare or grade, and what agents did, with questions about each part. */
import { Files, GitCompareArrows, ListChecks, Pilcrow, Rows2 } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useStore } from "zustand";
import { cn } from "@/lib/cn";
import { useShortcuts } from "@/lib/shortcuts";
import { IconButton, loadMarkdown, TextButton } from "@/ui";
import { useEditor, useProblems, useSession } from "../context";
import { Divider, EditorFrame, PanelHint, useSmall } from "../Frame";
import { Classes, Compare, LabelList, Relations, Suggestions } from "../panels";
import { TalkEditor } from "../talk/TalkEditor";
import { TextSize } from "../text/TextEditor";
import { ThumbBar } from "../text/ThumbBar";
import { Asks } from "./Asks";
import { ClipAsks, ClipBar, ClipKeys, Clips } from "./Clips";
import { Conversation } from "./Conversation";
import {
  type Asked,
  asShown,
  clipsIn,
  comparedIn,
  documentsIn,
  namesIn,
  type Part,
  partsOf,
  readContent,
} from "./content";
import { type Chat, ChatProvider, useAnswers, useFocus, useLabeling } from "./context";
import { Flow } from "./flow";
import { Keys, LabelDetails, useQuote, useTextChanges } from "./keys";
import { isTrace, LONG, leadOf } from "./lead";
import { disputed, useOthers } from "./others";
import { ReadingBar, TextSwitch } from "./ReadingBar";
import { isNarrow, Prompt, Responses } from "./Responses";
import { ShortReference, Sources } from "./Sources";
import { Trace } from "./Trace";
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

/** A chat that is there already, to read and judge. */
function GivenChat() {
  const session = useSession();
  const { item, response_order, label_schema: schema } = useEditor((s) => s.workspace);
  const marking = !!schema.classes?.length;
  const [base, layout, clips] = useMemo(() => {
    const content = readContent(item.content);
    const order = asShown(content.responses, response_order);
    const questions = schema.questions ?? [];
    const parts = partsOf(content, order, questions);
    const clips = clipsIn(order);
    const layout =
      order.length > 1 || clips
        ? "responses"
        : isTrace(content, questions)
          ? "trace"
          : "conversation";
    const always = clips
      ? "none"
      : { responses: "responses/", trace: "messages/", conversation: "none" }[layout];
    const asked = parts.filter((p) => p.questions.length || p.id.startsWith(always));
    const stops = clips || asked.some((p) => p.id !== "item") ? asked : parts;
    return [
      {
        content,
        order,
        questions,
        lead: leadOf(questions),
        names: namesIn(content.messages),
        flow: new Flow(session, parts, stops, comparedIn(content, order)),
      },
      layout,
      clips && { clips, together: new Together(clips.map((c) => c.id)) },
    ] as const;
  }, [item, response_order, schema, session]);
  const { flow, content, order } = base;

  // Offsets of labels count the characters of the text, so words are marked where all of them show.
  const [formatted, setFormatted] = useKept(marking ? "formatted-marking" : "formatted", !marking);
  const [comparing, setComparing] = useState(false);
  const [together, setTogether] = useKept("together", false);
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
  const part = useStore(flow.store, (f) => f.part);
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
        keys: "f",
        label: formatted ? "Show every character" : "Show formatted text",
        group: "Reading",
        run: () => setFormatted(!formatted),
      },
    ],
    !clips,
  );
  useShortcuts(
    [
      {
        keys: "d",
        label: "Mark words that differ",
        group: "Reading",
        run: () => setComparing(!comparing),
      },
      {
        keys: "s",
        label: "Scroll responses together",
        group: "Reading",
        run: () => setTogether(!together),
      },
    ],
    layout === "responses" && !clips,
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

  const small = useSmall();
  const narrow = small || (width > 0 && isNarrow(width));
  const wide = width >= 900;
  const reading = useStore(flow.store, (f) => f.documents);
  const documents = sources > 0 && (narrow ? reading : beside);
  const left = documents && wide ? Math.max(340, Math.min(480, width * 0.34)) : 0;

  // Submitting goes to the question that its message names.
  const reminded = useEditor((s) => s.reminded);
  const [missing] = useProblems();
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when somebody submits, not when problems change
  useEffect(() => {
    if (reminded && missing && !missing.annotation_id) flow.goToQuestion(missing.field);
  }, [reminded, flow]);

  const whole = flow.parts.find((p) => p.id === "item");
  const steps = flow.parts.some((p) => p.id.startsWith("messages/") && p.questions.length);
  // Few questions about the responses stand below them. With more, or with a panel that is there
  // anyway, only the comparison does.
  const below =
    layout !== "responses" || !whole || narrow
      ? () => false
      : whole.questions.length <= 3 && !others.size && !marking
        ? () => true
        : // Several comparisons stay with the reasons for them, and leave the room to the texts.
          whole.questions.filter((a) => a.question.type === "preference").length === 1
          ? (a: Asked) => a.question.type === "preference"
          : () => false;
  const inPanel =
    layout === "trace" && (steps || order.length)
      ? flow.parts.find((p) => p.id === part && !p.id.startsWith("context/"))
      : layout === "responses" || !small
        ? whole
        : undefined;
  /** Whether a question stands in the text and not in the panel of a phone. */
  const isInText = (key: string) =>
    !clips &&
    (layout === "trace"
      ? !steps && !order.length
      : layout === "conversation" || !whole?.questions.some((a) => a.key === key));
  const asksInPanel = !!inPanel?.questions.some((a) => !below(a));
  const hasPanel = asksInPanel || marking || layout === "trace" || (others.size > 0 && !small);
  const compact = !small && hasPanel; // a short reference is in the panel
  const asks = asksInPanel && inPanel && (
    <Asks
      key={inPanel.id}
      part={inPanel}
      only={(a) => !below(a)}
      className="px-1.5 py-2 max-md:pt-0"
    />
  );
  const compares = layout === "responses" && !clips;

  const conclusion = !narrow && whole?.questions.some(below) && (
    <Asks
      wide={clips ? "row" : true}
      folds={!clips}
      part={whole}
      only={below}
      // It stays in view while what is above scrolls, because it is what the task is for.
      className="sticky bottom-0 z-10 max-h-[45%] shrink-0 overflow-y-auto border-t bg-canvas px-2.5 py-1.5 [@media(max-height:40rem)]:static [@media(max-height:40rem)]:max-h-none"
    />
  );

  return (
    <ChatProvider value={chat}>
      <EditorFrame
        panelWidth={352}
        isInWork={isInText}
        peek={clips ? 148 : compares ? 128 : layout === "trace" && asksInPanel ? 150 : 70}
        thumb={(openPanel) =>
          marking && labeling ? (
            <ThumbBar onDetails={openPanel} />
          ) : clips ? (
            <ClipBar {...clips} small />
          ) : (
            <ReadingBar
              steps={!compares && (steps || flow.parts.length > LONG)}
              comparing={compares ? comparing : undefined}
              onComparing={() => setComparing(!comparing)}
              onFormatted={() => setFormatted(!formatted)}
              onJudge={openPanel}
            />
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
            {compares && (
              <>
                <IconButton
                  icon={GitCompareArrows}
                  label="Mark words that differ"
                  keys="d"
                  pressed={comparing}
                  onClick={() => setComparing(!comparing)}
                />
                <IconButton
                  icon={Rows2}
                  label="Scroll responses together"
                  keys="s"
                  pressed={together}
                  onClick={() => setTogether(!together)}
                />
              </>
            )}
            {!clips && (
              <>
                <IconButton
                  icon={Pilcrow}
                  label={formatted ? "Show every character" : "Show formatted text"}
                  keys="f"
                  pressed={!formatted}
                  onClick={() => setFormatted(!formatted)}
                />
                <TextSize />
                <Divider vertical />
              </>
            )}
            <IconButton
              icon={ListChecks}
              label="Next open question"
              keys="n"
              onClick={() => flow.nextOpen()}
            />
          </>
        }
        panel={
          hasPanel && (
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-chat>
              <ShortReference inline={compact} className="border-b px-4 py-3" />
              {small && clips && <ClipAsks clips={clips.clips} />}
              {small && asks}
              <Suggestions />
              <Compare />
              {marking && <LabelDetails />}
              {!small && asks && <div className={cn(marking && "border-b")}>{asks}</div>}
              {layout === "trace" && <NothingAsked flow={flow} part={inPanel} />}
              {marking && (
                <>
                  {!small && <Classes digits={labeling} />}
                  <Marked flow={flow} oneStep={layout === "trace"} />
                </>
              )}
            </div>
          )
        }
      >
        <Keys key={changes} differing={differing} together={together} alone={compares && narrow} />
        {clips && <ClipKeys key={`clips ${changes}`} {...clips} />}
        <div
          ref={ref}
          data-chat
          className={cn(
            // Exact characters: no joined "==" and no "x" that turns into a times sign.
            "flex h-full bg-canvas [font-feature-settings:'calt'_0] [font-variant-ligatures:none]",
            !wide && "flex-col",
          )}
          data-layout={layout}
        >
          {width > 0 && (
            <>
              {narrow && !small && (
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
              <div
                className={cn(
                  "flex min-h-0 min-w-0 flex-1 flex-col",
                  narrow && documents && "hidden",
                )}
              >
                {!hasPanel && <Suggestions />}
                {small && !hasPanel && others.size > 0 && <Compare />}
                {clips ? (
                  <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
                    <Clips {...clips} narrow={narrow} reference={!compact} />
                    {conclusion}
                  </div>
                ) : compares ? (
                  <Comparison narrow={narrow}>
                    <Prompt width={width - left} narrow={narrow} reference={!compact} />
                    <Responses width={width - left} comparing={comparing} together={together} />
                    {conclusion}
                  </Comparison>
                ) : layout === "trace" ? (
                  <Trace width={width - left} />
                ) : (
                  <Conversation width={width - left} whole={!inPanel} reference={!compact} />
                )}
              </div>
            </>
          )}
        </div>
      </EditorFrame>
    </ChatProvider>
  );
}

/** Why the panel holds no question about the step that is open. */
function NothingAsked({ flow, part }: { flow: Flow; part?: Part }) {
  const asks = useAnswers(() => !!part && flow.asks(part).length > 0);
  const end = useAnswers(() => part && flow.endBefore(part));
  if (asks) return null;
  return (
    <PanelHint>
      {end ? (
        <>
          {end.name} ended it, so this one needs no answer.{" "}
          <TextButton onClick={() => flow.goTo(end.id)}>Go to {end.name.toLowerCase()}</TextButton>
        </>
      ) : (
        "Nothing is asked about this step."
      )}
    </PanelHint>
  );
}

/**
 * The responses and what was asked. Where only one of them fits, the page scrolls as a whole, and
 * each response keeps the place where somebody stopped to read the other one.
 */
function Comparison({ narrow, children }: { narrow: boolean; children: ReactNode }) {
  const response = useFocus((f) => f.response);
  const page = useRef<HTMLDivElement>(null);
  const places = useRef(new Map<string, number>());
  const shown = useRef(response);
  useLayoutEffect(() => {
    const element = page.current;
    if (!element || !narrow || shown.current === response) return;
    const start = element.querySelector<HTMLElement>("[data-part^='responses/']")!.offsetTop - 8;
    const place = places.current.get(response) ?? Math.min(places.current.get("") ?? 0, start);
    shown.current = response;
    element.scrollTop = place;
  }, [response, narrow]);
  if (!narrow)
    return <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">{children}</div>;
  return (
    <div
      ref={page}
      data-scroll
      className="relative min-h-0 flex-1 overflow-y-auto"
      onScroll={(e) => {
        places.current.set(shown.current, e.currentTarget.scrollTop);
        places.current.set("", e.currentTarget.scrollTop);
      }}
    >
      {children}
    </div>
  );
}

/** The labels on words, and the links between them. */
function Marked({ flow, oneStep }: { flow: Flow; oneStep: boolean }) {
  const quote = useQuote();
  // Where one step shows at a time, a chosen label brings its step.
  const chosen = useEditor((s) => (s.selected.size === 1 ? [...s.selected][0] : undefined));
  useEffect(() => {
    const label = chosen && flow.session.state.labels.get(chosen);
    if (!oneStep || !label || label.kind !== "span" || !label.data.target) return;
    if (flow.partWith(label.data.target) === flow.part) return;
    flow.goTo(label.data.target);
    flow.session.select([label.id]);
  }, [chosen, oneStep, flow]);
  return (
    <>
      <Relations describe={quote} />
      <LabelList
        describe={quote}
        onOpen={(label) => {
          if (label.kind !== "span" || !label.data.target) return;
          flow.goTo(label.data.target);
          flow.session.select([label.id]);
        }}
        empty={
          useSmall()
            ? "Nothing is marked yet. Tap a word in the plain text, then its class."
            : "Nothing is marked yet. Select words, or press the right arrow and choose a class with its number."
        }
      />
    </>
  );
}
