/** What the editors need to know about a review. */
import { useEffect, useRef } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { Board, Projection } from "../canvas/board";
import { useEditor, useSession } from "../context";
import { useToCheck } from "../panels/toCheck";
import type { Label } from "../types";
import {
  answerOf,
  askedOf,
  type ReviewState,
  type Sight,
  type Standing,
  standingOf,
} from "./review";
import type { Dispute } from "./versions";

const NOTHING = createStore<ReviewState>()(() => ({
  open: null,
  editing: false,
  now: new Map(),
  settled: new Map(),
  pointed: null,
  wasAccepted: false,
}));

/** Part of the state of the review, which is empty where nobody reviews several people. */
export function useReview<T>(select: (state: ReviewState) => T): T {
  return useStore(useSession().review?.store ?? NOTHING, select);
}

/** How many questions there are, and how many of them nobody has decided or looked at yet. */
export function useCounts(): { all: number; open: number; most: number } {
  const { review } = useSession();
  const state = useReview((s) => s);
  const asked = askedOf(review?.disputes ?? [], state);
  const standings = asked.map((d) => standingOf(d, state));
  const of = (standing: string) => standings.filter((s) => s === standing).length;
  return { all: asked.length, open: of("open"), most: of("most") };
}

const FURTHEST: Standing[] = ["open", "most", "settled"];
/** How far answers are that people gave differently, by their keys: what is left to do for any. */
export function useStanding(keys: readonly string[]): Standing | null {
  const { review } = useSession();
  return useReview((s) => {
    const asked = askedOf(review?.disputes ?? [], s).filter((d) => keys.includes(answerOf(d)));
    const standings = asked.map((d) => standingOf(d, s));
    return FURTHEST.find((standing) => standings.includes(standing)) ?? null;
  });
}

/** The key of the answer that the review asks about now, or null. */
export function useAnswerAsked(): string | null {
  const { review } = useSession();
  return useReview((s) => (s.open && review?.dispute && answerOf(review.dispute)) || null);
}

/**
 * The class of what the review asks about now, also when the reviewer has no label of it: null if
 * it has none, and undefined while nothing is asked.
 */
export function useClassAsked(): string | null | undefined {
  const { review } = useSession();
  return useReview((s) => (s.open && !s.editing ? review?.dispute?.class_id : undefined));
}

/** Whether the digits choose what people said, and nothing else. */
export const useIsLed = (): boolean => useReview((s) => s.open !== null && !s.editing);

/**
 * Calls this when somebody begins to change by hand what was written, with the label that has it and
 * the name of the attribute, so that the caret goes there.
 */
export function useByHand(
  about: Dispute["about"],
  write: (label: Label, name: string | null) => void,
): void {
  const { review } = useSession();
  const isByHand = useReview((s) => s.editing);
  const latest = useRef(write);
  latest.current = write;
  useEffect(() => {
    const dispute = isByHand ? review?.dispute : undefined;
    const [label] = dispute?.about === about ? review!.own(dispute) : [];
    if (label) latest.current(label, dispute!.name);
  }, [isByHand, review, about]);
}

/** In a recording and a text whatever is marked becomes a label, without a tool for it. */
const ALWAYS_DRAWN = ["audio", "series", "text", "chat"];

/**
 * Whether the review is what comes next, so that its bar is in place of the one of the editor:
 * while a question is open, and while nobody does anything else, such as changing it by hand. In a
 * finished task where all agree it has nothing to say.
 */
export function useIsReviewing(): boolean {
  const { review } = useSession();
  const isEdited = useReview((s) => s.editing && review?.dispute?.about !== "answer");
  const isOpen = useReview((s) => s.open !== null);
  const isIdle = useEditor(
    ({ drawing, oneByOne, linkMode, workspace: { item } }) =>
      !(drawing && !ALWAYS_DRAWN.includes(item.modality)) && !oneByOne && linkMode === null,
  );
  const isNone = useEditor((s) => s.selected.size === 0);
  const readOnly = useEditor((s) => s.readOnly);
  const { all, open, most } = useCounts();
  const { hasPlaces } = useToCheck();
  const isNext = isNone && (open + most > 0 || !hasPlaces) && (all > 0 || !readOnly);
  return !!review && isIdle && !isEdited && (isOpen || isNext);
}

/**
 * Shows what a question of the review is about, whenever another one is opened, and with null
 * everything again, as soon as none is and nothing is selected.
 */
export function useSight(show: ((sight: Sight | null) => void) | null | undefined): void {
  const session = useSession();
  const open = useReview((s) => s.open);
  const latest = useRef(show);
  latest.current = show;
  const before = useRef<string | null>(null);
  const isReady = !!show;
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when another question is opened
  useEffect(() => {
    if (!isReady) return;
    if (open) latest.current?.(session.review!.sight);
    else if (before.current && !session.state.selected.size) latest.current?.(null);
    before.current = open;
  }, [open, isReady]);
}

/** How much of the lower edge of the work the question lies on, in pixels of the screen. */
const coveredOf = (work: HTMLElement, bar: HTMLElement | null): number =>
  bar ? Math.max(0, work.getBoundingClientRect().bottom - bar.getBoundingClientRect().top) : 0;

/**
 * The same on a picture, where everything else steps back. What is on a page comes as close as it
 * takes to read it, and in a picture what people outlined differently does.
 *
 * @param go Turns to the page, frame or slice, and returns how labels are read there.
 */
export function useSightOn(
  board: Board | null,
  go?: (sight: Sight) => Projection | undefined,
): void {
  const { review } = useSession();
  const isOpen = useReview((s) => s.open !== null && !s.editing);
  useSight(
    board &&
      ((sight) => {
        if (board.tool.makes.length) board.pickTool("select");
        if (!sight) return board.stage.showAll();
        board.stage.measure(); // on a phone the question takes its room from the work
        const isClose = board.stage.scrolls || review!.dispute?.about === "place";
        const covered = coveredOf(board.stage.host, review!.bar);
        board.bring(sight.labels, go?.(sight), isClose, covered);
      }),
  );
  const isPlaced = isOpen && !!review?.sight.labels.length;
  useEffect(() => {
    board?.stage.setDim(isPlaced);
    return () => board?.stage.setDim(false);
  }, [board, isPlaced]);
}
