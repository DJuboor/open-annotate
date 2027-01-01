/** What is asked about one turn, on the sheet beside the conversation. */
import { useMemo } from "react";
import { cn } from "@/lib/cn";
import { Letters, OneOf, Rows, useCells } from "../chat/AnswerSheet";
import { ChatProvider, useChat, useFocus } from "../chat/context";
import { PanelHint, useSmall } from "../Frame";
import { answered, isWriting } from "../turns";
import type { Turn } from "../types";
import { asChat, newTurn, partsOfTurn } from "./parts";

/**
 * The questions about the turn that is read, which is mostly the last one. They are there before
 * its answers are, so that nothing moves when somebody can answer them.
 */
export function TurnQuestions({ turns, answers }: { turns: Turn[]; answers: number }) {
  const chat = useChat();
  const small = useSmall(); // there the height is for the questions
  const number = useFocus((f) => Number(f.message.split("/")[1] ?? 0));
  const first = useMemo(() => newTurn("", answers), [answers]);
  const turn = turns[number] ?? first;
  const waits = isWriting(turn);
  const all = chat.flow.parts.filter((p) => /^turns\/\d+$/.test(p.id));
  const own = all[number]!;
  const known = waits ? partsOfTurn(turn, number, chat.questions) : chat.flow.parts;
  const parts = known.filter((p) => `${p.id}/`.startsWith(`${own.id}/`) && p.questions.length);
  const inTurn = useMemo(() => ({ ...chat, ...asChat(turn) }), [chat, turn]);
  // What is asked about several answers alike are columns.
  const groups = [parts.filter((p) => p.id !== own.id), parts.filter((p) => p.id === own.id)];
  if (parts[0]?.id === own.id) groups.reverse();
  const cells = useCells(groups.find((group) => group[0] && group[0].id !== own.id) ?? [own]);
  return (
    <ChatProvider value={inTurn}>
      <section aria-label={own.name} className="px-1.5 py-2.5">
        {!(small && number >= turns.length - 1) && <OneOf part={own} all={all} />}
        <div
          key={own.id}
          inert={waits}
          className={cn(cells, "transition-opacity duration-300", waits && "opacity-45")}
        >
          {groups.map(
            (group) =>
              group.length > 0 && (
                <div key={group[0]!.id}>
                  {group.length > 1 && <Letters parts={group} />}
                  <Rows parts={group} />
                </div>
              ),
          )}
          {!parts.length && <PanelHint>{whyNothing(turn)}</PanelHint>}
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
