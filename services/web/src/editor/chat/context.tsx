import { createContext, use, useEffect, useRef } from "react";
import { useStore } from "zustand";
import { useEditor } from "../context";
import type { Answers } from "../required";
import { useMarking } from "../text/marking";
import type { LabelSchema } from "../types";
import type { ChatContent, Response } from "./content";
import { answersOf, type Flow, type Focus } from "./flow";

/** What the parts of the chat editor share. */
export interface Chat {
  flow: Flow;
  content: ChatContent;
  /** The responses as they stand on screen: the first one is A. */
  order: Response[];
  questions: NonNullable<LabelSchema["questions"]>;
  /** The agents and people who have a name, in the order they first speak. */
  names: string[];
  /** Text is drawn as Markdown, or else with every character it has. */
  formatted: boolean;
  /** The label schema has classes for words. */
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

/**
 * Whether a key brought the focus there. What is pressed becomes active with the click, because
 * rows grow and shrink then, and must not do so between the button going down and up.
 */
export const isByKey = (field: Element): boolean =>
  field.matches(":focus-visible") && !field.matches(":active");

/**
 * Brings the beginning of a part into view when a key took somebody there. What is in view already
 * stays where it is, so nothing moves under the eyes of a reader.
 */
export function useReveal<T extends HTMLElement>(here: boolean) {
  const ref = useRef<T>(null);
  const move = useFocus((f) => f.move);
  const was = useRef(false);
  const seen = useRef(0);
  useEffect(() => {
    const element = ref.current;
    // A finger that touches a part is there already: scrolling now would lose the tap.
    const moved = move > 0 && move !== seen.current;
    seen.current = move;
    // From question to question of a part, its beginning does not come back.
    const stays = was.current;
    was.current = here;
    if (!here || !moved || !element || stays) return;
    const pane = element.closest<HTMLElement>("[data-scroll]")!;
    const [box, view] = [element.getBoundingClientRect(), pane.getBoundingClientRect()];
    if (box.top < view.top || box.bottom > view.bottom) pane.scrollTop += box.top - view.top - 12;
  }, [here, move]);
  return ref;
}
