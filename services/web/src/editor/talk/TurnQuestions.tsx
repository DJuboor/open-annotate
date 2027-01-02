/** What is asked about one turn, on the card beside the conversation. */
import { useMemo } from "react";
import { Letters, OneOf, Rows, useCells } from "../chat/AnswerSheet";
import { ChatProvider, useChat, useFocus } from "../chat/context";
import { useSmall } from "../Frame";
import { answered, isWriting } from "../turns";
import type { Turn } from "../types";
import { asChat, isAboutAll, newTurn } from "./parts";

const FIRST = newTurn("", 1);

/**
 * The questions about the turn that is read, which is mostly the last one. Until its answers are
 * there nobody can say anything about them, so one line says what will be asked.
 */
export function TurnQuestions({ turns }: { turns: Turn[] }) {
  const chat = useChat();
  const small = useSmall(); // there the height is for the questions
  const number = useFocus((f) => Number(f.message.split("/")[1] ?? 0));
  const turn = turns[number] ?? FIRST;
  const all = chat.flow.parts.filter((p) => /^turns\/\d+$/.test(p.id));
  const own = all[number]!;
  const parts = chat.flow.parts.filter(
    (p) => `${p.id}/`.startsWith(`${own.id}/`) && p.questions.length,
  );
  const inTurn = useMemo(() => ({ ...chat, ...asChat(turn) }), [chat, turn]);
  // What is asked about several answers alike are columns.
  const groups = [parts.filter((p) => p.id !== own.id), parts.filter((p) => p.id === own.id)];
  if (parts[0]?.id === own.id) groups.reverse();
  const cells = useCells(groups.find((group) => group[0] && group[0].id !== own.id) ?? [own]);
  if (turn === FIRST || isWriting(turn)) {
    const later = chat.questions.filter((q) => !isAboutAll(q));
    return (
      <p className="px-2.5 py-1.5 text-pretty text-ink-3">
        After each message: {later.map((q) => q.title).join(" ")}
      </p>
    );
  }
  return (
    <ChatProvider value={inTurn}>
      <section aria-label={own.name}>
        {turns.length > 1 && !(small && number >= turns.length - 1) && (
          <OneOf part={own} all={all} />
        )}
        <div key={own.id} className={cells}>
          {groups.map(
            (group) =>
              group.length > 0 && (
                <div key={group[0]!.id}>
                  {group.length > 1 && <Letters parts={group} />}
                  <Rows parts={group} />
                </div>
              ),
          )}
          {!parts.length && <p className="px-2.5 py-1.5 text-ink-3">{whyNothing(turn)}</p>}
        </div>
      </section>
    </ChatProvider>
  );
}

function whyNothing(turn: Turn): string {
  const count = answered(turn).length;
  if (!count) return "No answer came. Ask again, or take your message back.";
  return count < 2 && turn.responses.length > 1
    ? "Only one answer came, so there is nothing to compare."
    : "Nothing is asked about this message.";
}
