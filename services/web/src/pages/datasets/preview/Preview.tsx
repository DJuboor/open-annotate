/** Shows an item of any kind, large enough to decide about it, with labels on it. Not to edit. */
import { useQuery } from "@tanstack/react-query";
import { lazy, type ReactNode, Suspense, useLayoutEffect, useRef, useState } from "react";
import { Criteria } from "@/editor/chat/Criteria";
import {
  openTopicOf,
  readContent,
  resultOf,
  type Step,
  stepsOf,
  videoIn,
  wordsOf,
} from "@/editor/chat/content";
import { Opening } from "@/editor/chat/Opening";
import { useOpensAt } from "@/editor/chat/page";
import { cn } from "@/lib/cn";
import { clock, count, plural } from "@/lib/format";
import { panesAround } from "@/lib/scroll";
import { Markdown, Notice, Skeleton, SoundPlayer, Swatch, TextButton } from "@/ui";
import type { ItemDetail } from "../words";
import { type Drawn, Picture } from "./Picture";

const Cloud = lazy(() => import("./Cloud"));
const Pages = lazy(() => import("./Pages"));
const Scan = lazy(() => import("./Scan"));
const Series = lazy(() => import("./Series"));

/** What has to be known of an item to show it. */
export type Shown = Pick<ItemDetail, "key" | "modality" | "url" | "content" | "width" | "height"> &
  Partial<Pick<ItemDetail, "id" | "thumb_url" | "state" | "duration_ms">>;

/** It fills the element around it, which has a size, a position, and scrolls what is longer. */
export function Preview({
  item,
  drawn,
  small,
}: {
  item: Shown;
  drawn?: Drawn;
  /** One of several on a page: the original of a picture is loaded only to look at its pixels. */
  small?: boolean;
}) {
  const { modality, url, content } = item;
  if (modality === "chat" && content) return <Chat content={content} />;
  if (modality === "text") {
    return typeof content?.text === "string" ? (
      <Words text={content.text} drawn={drawn} />
    ) : url ? (
      <TextFile url={url} />
    ) : null;
  }
  if (!url) {
    return item.state === "processing" ? (
      <Skeleton className="absolute inset-0 size-full rounded-none" />
    ) : (
      <Middle>
        <Notice tone="warn">This file is in a bucket that is not connected any more.</Notice>
      </Middle>
    );
  }
  if (modality === "image") return <Picture item={item} drawn={drawn} small={small} />;
  if (modality === "video") {
    return (
      // biome-ignore lint/a11y/useMediaCaption: these are files to label, without captions
      <video
        src={url}
        poster={item.thumb_url ?? undefined}
        controls
        playsInline
        preload="metadata"
        className="absolute inset-0 size-full"
      />
    );
  }
  if (modality === "audio") {
    return (
      <Middle>
        <SoundPlayer
          recording={{ ...item, id: item.id ?? item.key, sound_url: url }}
          isLarge={!small}
        />
        {drawn && <Segments {...drawn} />}
      </Middle>
    );
  }
  return (
    <Suspense fallback={<Skeleton className="absolute inset-0 size-full rounded-none" />}>
      {modality === "volume" ? (
        <Scan key={url} item={item} drawn={drawn} small={small} />
      ) : modality === "series" ? (
        <Series item={item} drawn={drawn} small={small} />
      ) : modality === "pointcloud" ? (
        <Cloud url={url} />
      ) : (
        <Pages key={url} url={url} />
      )}
    </Suspense>
  );
}

const Middle = ({ children }: { children: ReactNode }) => (
  <div className="grid min-h-full place-items-center p-6">
    <div className="w-full max-w-2xl">{children}</div>
  </div>
);

/** A column of text to read, which scrolls when it is long. A few words stand in the middle. */
const Reading = ({ children, isShort }: { children: ReactNode; isShort?: boolean }) => (
  <div
    className={cn(
      "@container min-h-full bg-canvas",
      isShort && "absolute inset-0 grid items-center overflow-auto",
    )}
  >
    <div
      className={cn(
        "mx-auto max-w-[49rem] px-5 @xl:px-10 py-6 @xl:py-10",
        isShort ? "text-balance text-[1.375rem] leading-[1.45]" : "text-reading",
      )}
    >
      {children}
    </div>
  </div>
);

const SHOWN = 20_000;
const SHORT = 280; // characters, about the length of a post

function Words({ text, drawn }: { text: string; drawn?: Drawn }) {
  const [all, setAll] = useState(false);
  return (
    <Reading isShort={text.length <= SHORT}>
      <p dir="auto" className="whitespace-pre-wrap [overflow-wrap:anywhere]">
        <Marked text={all ? text : text.slice(0, SHOWN)} drawn={drawn} />
      </p>
      {!all && text.length > SHOWN && (
        <TextButton className="mt-3 text-small" onClick={() => setAll(true)}>
          Show all {count(text.length)} characters
        </TextButton>
      )}
    </Reading>
  );
}

const lookUp = ({ schema }: Drawn, id: string) => {
  const found = schema.classes?.find((c) => c.id === id);
  return { name: found?.name ?? id, color: found?.color ?? "var(--ink-4)" };
};

/** Words with the names of what they are. Offsets count code points, not the units of strings. */
function Marked({ text, drawn }: { text: string; drawn?: Drawn }) {
  const spans = drawn?.labels.filter((a) => a.kind === "span") ?? [];
  if (!drawn || !spans.length) return text;
  const letters = [...text];
  const at = (a: (typeof spans)[number]) => [Number(a.data.start), Number(a.data.end)] as const;
  const cuts = [...new Set([0, letters.length, ...spans.flatMap(at)])]
    .filter((n) => n <= letters.length)
    .sort((a, b) => a - b);
  return cuts.slice(0, -1).map((from, i) => {
    const words = letters.slice(from, cuts[i + 1]).join("");
    const over = spans.filter((a) => at(a)[0] <= from && at(a)[1] > from);
    const top = over.at(-1);
    if (!top) return words;
    const { name, color } = lookUp(drawn, top.class_id);
    return (
      <mark
        key={from}
        title={over.map((a) => lookUp(drawn, a.class_id).name).join(", ")}
        className="rounded-xs px-0.5 text-inherit"
        style={{ background: `color-mix(in oklab, ${color} 26%, transparent)` }}
      >
        {words}
        {at(top)[1] === cuts[i + 1] && (
          <span className="ml-1 font-[600] text-caption text-ink-2">{name}</span>
        )}
      </mark>
    );
  });
}

/** What is heard when, and the words that somebody wrote down. */
function Segments(drawn: Drawn) {
  const startOf = (a: Drawn["labels"][number]) => Number(a.data.start_ms ?? 0);
  const segments = drawn.labels
    .filter((a) => a.kind === "segment")
    .sort((a, b) => startOf(a) - startOf(b));
  return (
    <ol className="mt-4 space-y-1.5 text-body">
      {segments.map((s) => {
        const { name, color } = lookUp(drawn, s.class_id);
        return (
          <li key={s.id} className="flex items-baseline gap-3">
            <span className="num shrink-0 text-ink-3 text-small">{clock(startOf(s))}</span>
            <Swatch color={color} />
            <span className="min-w-0">
              <span className="font-[600]">{name}</span> {String(s.data.text ?? "")}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function TextFile({ url }: { url: string }) {
  const { data, error } = useQuery({
    queryKey: ["text-file", url.split("?")[0]],
    queryFn: async () => {
      const answer = await fetch(url);
      if (!answer.ok) throw new Error("This file could not be loaded.");
      return answer.text();
    },
  });
  if (error) {
    return (
      <Middle>
        <Notice tone="bad">{error.message}</Notice>
      </Middle>
    );
  }
  return data === undefined ? (
    <Reading>
      <Skeleton className="h-40 w-full" />
    </Reading>
  ) : (
    <Words text={data} />
  );
}

const ROLES: Record<string, string> = {
  system: "Instructions",
  developer: "Instructions",
  user: "User",
  assistant: "Assistant",
  tool: "Tool result",
};

/** A chat with responses opens at the question that they answer, with the rest above it. */
function Chat({ content }: { content: Record<string, unknown> }) {
  const chat = readContent(content);
  const steps = stepsOf(chat.messages);
  const last = chat.responses.length ? steps.findLastIndex((s) => s.message.role === "user") : 0;
  const from = Math.max(last, 0);
  const body = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    pane.current = body.current && (panesAround(body.current).next().value ?? null);
  }, []);
  useOpensAt(pane, from > 0 ? "[data-opens]" : null);
  const said = (step: Step) => (
    <Said key={step.index} step={step} name={ROLES[step.message.role] ?? step.message.role} />
  );
  const topic = openTopicOf(chat);
  if (topic)
    return (
      <Middle>
        <Opening title={topic}>Nothing was said yet.</Opening>
      </Middle>
    );
  return (
    <Reading>
      <div ref={body} className="space-y-5">
        {steps.slice(0, from).map(said)}
        {from > 0 && (
          <p data-opens className="text-center text-caption text-ink-3">
            {plural(from, "earlier message")} above
          </p>
        )}
        {steps.slice(from).map(said)}
      </div>
      {chat.responses.length > 0 && (
        <div className="mt-7 grid @2xl:grid-cols-2 gap-x-8 gap-y-7">
          {chat.responses.map((response, i) => (
            <section key={response.id} className="min-w-0 border-t pt-3">
              <h3 className="mb-1.5 font-[580] text-small">
                Response {String.fromCharCode(65 + i)}
              </h3>
              {typeof response.content === "string" ? (
                <Markdown className="text-body">{response.content}</Markdown>
              ) : (
                response.content?.map((piece, i) => <Clip key={i} url={videoIn(piece)} />)
              )}
              {stepsOf(response.messages ?? []).map((step) => (
                <Said key={step.index} step={step} name={ROLES[step.message.role] ?? ""} />
              ))}
            </section>
          ))}
        </div>
      )}
      {chat.rubric.length > 0 && (
        <div className="mt-7 border-t pt-3">
          <h3 className="mb-2 font-[580] text-small">What a good response does</h3>
          <Criteria rubric={chat.rubric} points />
        </div>
      )}
    </Reading>
  );
}

const Clip = ({ url }: { url?: string }) =>
  // biome-ignore lint/a11y/useMediaCaption: nobody has written captions for it
  url ? <video src={url} controls loop playsInline className="w-full rounded-md" /> : null;

function Said({ step, name }: { step: Step; name: string }) {
  const text = wordsOf(step.message);
  const isQuiet = step.message.role === "system" || step.message.role === "tool";
  return (
    <div
      className={cn(
        step.message.role === "user" && "ml-auto w-fit max-w-[85%] rounded-md bg-sunken px-4 py-3",
      )}
    >
      <p className="mb-1 font-[560] text-caption text-ink-3">{name}</p>
      {text &&
        (isQuiet ? <Output text={text} /> : <Markdown className="text-body">{text}</Markdown>)}
      {Array.isArray(step.message.content) &&
        step.message.content.map((piece, i) => <Clip key={i} url={videoIn(piece)} />)}
      {step.message.tool_calls?.map((call, i) => {
        const given = call.function?.arguments;
        const result = resultOf(step, i);
        return (
          <details key={i} open className="mt-2 rounded-sm bg-sunken px-3 py-2 text-small">
            <summary className="cursor-pointer font-mono text-caption">
              {call.function?.name ?? "Unknown tool"}
            </summary>
            <Output text={typeof given === "string" ? given : JSON.stringify(given, null, 2)} />
            {result && <Output text={wordsOf(result.message)} />}
          </details>
        );
      })}
    </div>
  );
}

const Output = ({ text }: { text: string }) => (
  <p className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-caption text-ink-2 [overflow-wrap:anywhere]">
    {text.slice(0, SHOWN)}
  </p>
);
