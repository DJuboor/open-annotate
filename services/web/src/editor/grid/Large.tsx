/** One item as large as the window allows. The keys and the answers below work as on the wall. */
import { ArrowLeft } from "lucide-react";
import { type PointerEvent, useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import { cn } from "@/lib/cn";
import { IconButton, messageOf, Notice } from "@/ui";
import type { Question } from "../types";
import { AnswerChip, chosenIn } from "./Tile";
import { answerOf, isUnchecked, type Tile } from "./work";

const SWIPE = 48; // pixels

export function Large({
  tile,
  question,
  onStep,
  onClose,
}: {
  tile: Tile;
  question: Question;
  onStep: (by: 1 | -1) => void;
  onClose: () => void;
}) {
  const { task } = tile;
  // The page has only the first words of a text, and not why something was sent back.
  const isText = task.preview !== null;
  const { data, error } = api.useQuery(
    "get",
    "/tasks/{task_id}",
    { params: { path: { task_id: task.task_id }, query: { stage: "annotate" } } },
    { enabled: isText || task.was_returned },
  );
  const text = data?.item.content?.text;
  const answer = answerOf(tile, question.id);
  const swipe = useRef<{ x: number; y: number } | null>(null);
  // Zoomed in with two fingers, one finger moves the picture and does not go to the next.
  const [isZoomed, setZoomed] = useState(false);
  useEffect(() => {
    const view = window.visualViewport;
    const look = () => setZoomed((view?.scale ?? 1) > 1.01);
    view?.addEventListener("resize", look);
    return () => view?.removeEventListener("resize", look);
  }, []);
  const touch = isZoomed ? "touch-auto" : "touch-pan-y touch-pinch-zoom";
  const end = (e: PointerEvent) => {
    const from = swipe.current;
    swipe.current = null;
    if (!from) return;
    const [dx, dy] = [e.clientX - from.x, e.clientY - from.y];
    if (Math.abs(dx) > SWIPE && Math.abs(dx) > Math.abs(dy) * 1.5) onStep(dx < 0 ? 1 : -1);
  };
  return (
    <section
      aria-label={task.item_key}
      onPointerDown={(e) => {
        if (e.pointerType === "touch")
          swipe.current = e.isPrimary && !isZoomed ? { x: e.clientX, y: e.clientY } : null;
      }}
      onPointerUp={end}
      onPointerCancel={() => {
        swipe.current = null;
      }}
      className={cn("absolute inset-0 z-20 flex select-none flex-col bg-canvas", touch)}
    >
      <header className="flex h-12 shrink-0 items-center gap-2 px-2">
        <IconButton icon={ArrowLeft} label="Back to all" keys="space" onClick={onClose} />
        <h2 className="min-w-0 truncate font-[600]">{task.item_key}</h2>
        {answer &&
          chosenIn(question, answer.data.value).map((c) => (
            <AnswerChip key={String(c.value)} choice={c} unchecked={isUnchecked(tile, answer)} />
          ))}
      </header>
      {answer?.data.note && (
        <p className="max-h-24 shrink-0 select-text overflow-y-auto px-4 pb-2 text-ink-2 text-small">
          {answer.data.note}
        </p>
      )}
      {data?.returned_because && (
        <Notice tone="warn" className="mx-3 mb-2" title="Sent back">
          {data.returned_because}
        </Notice>
      )}
      <div className={cn("relative min-h-0 flex-1 overflow-y-auto", touch)}>
        {isText ? (
          <p
            dir="auto"
            translate="no"
            className="mx-auto max-w-[40em] select-text whitespace-pre-wrap px-6 py-8 text-reading [overflow-wrap:anywhere]"
          >
            {typeof text === "string" ? text : `${task.preview}…`}
            {error && <span className="mt-4 block text-bad">{messageOf(error)}</span>}
          </p>
        ) : (
          // The small picture shows until the large one is there.
          <div
            className="absolute inset-0 bg-center bg-contain bg-no-repeat"
            style={{ backgroundImage: task.thumb_url ? `url("${task.thumb_url}")` : undefined }}
          >
            <img
              key={task.task_id}
              src={task.url ?? task.thumb_url ?? undefined}
              alt={task.item_key}
              draggable={false}
              className="relative size-full object-contain"
            />
          </div>
        )}
      </div>
    </section>
  );
}
