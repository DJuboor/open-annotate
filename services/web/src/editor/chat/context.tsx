import { createContext, use, useEffect, useRef } from "react";
import { useStore } from "zustand";
import { useEditor } from "../context";
import { useSmall } from "../Frame";
import type { Answers } from "../required";
import { useMarking } from "../text/marking";
import type { LabelSchema, Question } from "../types";
import { type ChatContent, documentsIn, type Response } from "./content";
import { answersOf, type Flow, type Focus } from "./flow";

/** What the parts of the chat editor share. */
export interface Chat {
  flow: Flow;
  content: ChatContent;
  /** The responses as they stand on screen: the first one is A. */
  order: Response[];
  questions: NonNullable<LabelSchema["questions"]>;
  /** The question to say once above all messages, see lead.ts. */
  lead: Question | null;
  /** The agents and people who have a name, in the order they first speak. */
  names: string[];
  /** Text is drawn as Markdown, or else with every character it has. */
  formatted: boolean;
  /** The label schema has classes for words, which are marked in the plain text. */
  marking: boolean;
}

const ChatContext = createContext<Chat | null>(null);
export const ChatProvider = ChatContext;

export function useChat(): Chat {
  const chat = use(ChatContext);
  if (!chat) throw new Error("useChat works only inside the chat editor");
  return chat;
}

export function useFocus<T>(select: (focus: Focus) => T): T {
  return useStore(useChat().flow.store, select);
}

/** Something about the answers. Return a value that stays the same while nothing changes. */
export function useAnswers<T>(select: (answers: Answers) => T): T {
  return useEditor((s) => select(answersOf(s.labels)));
}

/** Whether words or labels are in focus, so digits mean classes and not answers. */
export function useLabeling(): boolean {
  const selected = useEditor((s) => s.selected.size > 0);
  const cursor = useMarking((s) => s.cursor !== null);
  return selected || cursor;
}

/** The question about every message on a phone, where its buttons stay below the thumb. */
export function useAtThumb(): Question | null {
  const { lead, content } = useChat();
  return useSmall() && !documentsIn(content) ? lead : null;
}

/** Answers in a row that scrolls sideways count as a pane as well, says the browser. */
const scrollsDown = (pane: HTMLElement): boolean =>
  /auto|scroll/.test(getComputedStyle(pane).overflowY) && pane.scrollHeight > pane.clientHeight + 1;

/**
 * Brings a part or question into view when a key took somebody there. What is in view already
 * stays where it is, so nothing moves under the eyes of a reader.
 */
export function useReveal<T extends HTMLElement>(here: boolean, block: "start" | "nearest") {
  const ref = useRef<T>(null);
  const move = useFocus((f) => f.move);
  const was = useRef(false);
  const seen = useRef(0);
  useEffect(() => {
    const element = ref.current;
    // A finger that touches a part is there already: scrolling now would lose the tap.
    const moved = move !== seen.current;
    seen.current = move;
    // From question to question of a part, its beginning does not come back.
    const stays = block === "start" && was.current;
    was.current = here;
    if (!here || !moved || !element || stays) return;
    const box = element.getBoundingClientRect();
    let pane = element.parentElement;
    while (pane && !scrollsDown(pane)) {
      const { left, right } = pane.getBoundingClientRect();
      const past = Math.max(0, box.right - right) || Math.min(0, box.left - left);
      if (past && pane.scrollWidth > pane.clientWidth)
        pane.scrollBy({ left: past, behavior: "smooth" });
      pane = pane.parentElement;
    }
    if (!pane) return;
    const view = pane.getBoundingClientRect();
    // What is asked about all answers stays at the lower edge, over the end of what is above it.
    const bar = pane.querySelector("[data-over-end]");
    const isAbove = bar && element.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING;
    const bottom = isAbove ? Math.min(view.bottom, bar.getBoundingClientRect().top) : view.bottom;
    if (box.top >= view.top && box.bottom <= bottom) return;
    if (block === "start" || box.height > bottom - view.top || box.top < view.top)
      pane.scrollTop += box.top - view.top - 12;
    else pane.scrollTop += box.bottom - bottom + 12;
  }, [here, move, block]);
  return ref;
}
