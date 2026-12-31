import { useMemo } from "react";
import { type Asked, comparedIn, letter, plainText, wordsOf } from "./content";
import { useChat } from "./context";

/** Names of responses, and the texts from which a better answer can start. */
export function useWords() {
  const { content, order } = useChat();
  return useMemo(() => {
    const letterOf = (id: string) => {
      const at = order.findIndex((r) => r.id === id);
      return at < 0 ? id : letter(at);
    };
    const compared = comparedIn(content, order);
    const textOf = (id: string) => {
      const response = content.responses.find((r) => r.id === id);
      return (
        plainText(response?.content) || wordsOf(response?.messages?.at(-1) ?? { role: "assistant" })
      );
    };
    const startsFor = ({ question, target }: Asked): { name: string; text: string }[] => {
      const [kind, id = ""] = target?.split("/") ?? [];
      const found =
        kind === "messages"
          ? [{ name: "Start from this message", text: wordsOf(content.messages[Number(id)]!) }]
          : kind === "responses"
            ? [{ name: "Start from this response", text: textOf(id) }]
            : (question.scope ?? "item") === "item"
              ? order.map((r) => ({
                  name:
                    order.length > 1 ? `Start from ${letterOf(r.id)}` : "Start from the response",
                  text: textOf(r.id),
                }))
              : [];
      return found.filter((s) => s.text);
    };
    return { letterOf, compared, startsFor };
  }, [content, order]);
}
