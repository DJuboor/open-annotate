/** What a review calls the parts of a chat, its responses and the words in it. */
import { type ReactNode, useMemo } from "react";
import { CALLS, CallsContext } from "../review/words";
import { useChat } from "./context";
import { useQuote } from "./keys";
import { useWords } from "./words";

export function ChatCalls({ children }: { children: ReactNode }) {
  const { flow } = useChat();
  const { letterOf, compared } = useWords();
  const quote = useQuote();
  const calls = useMemo(() => {
    const asked = new Map(flow.parts.flatMap((p) => p.questions.map((a) => [a.key, a])));
    // Of an answer about a criterion, the response: what the criterion is says the question.
    const partOf = (target: string) =>
      flow.parts.find((p) => target === p.id || target.startsWith(`${p.id}/`))?.name ?? "";
    return {
      ...CALLS,
      partOf,
      letterOf,
      compared: compared ?? (["A", "B"] as const),
      quote,
      askedAs: (key: string) => asked.get(key)?.question.title,
    };
  }, [flow, letterOf, compared, quote]);
  return <CallsContext value={calls}>{children}</CallsContext>;
}
