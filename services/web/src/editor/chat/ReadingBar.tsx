/**
 * What the thumb works with in a chat on a phone: which text shows, the way from step to step,
 * and how the text looks. It stays in view, so reading and judging need no scrolling back.
 */
import {
  AArrowDown,
  AArrowUp,
  ALargeSmall,
  ChevronDown,
  ChevronUp,
  GitCompareArrows,
  ListChecks,
  Pilcrow,
} from "lucide-react";
import { useEffect } from "react";
import { Button, IconButton, Menu, Segmented } from "@/ui";
import { useEditor } from "../context";
import { choicesOf } from "../panels/answerKeys";
import { ChoiceButton } from "../panels/fields";
import { canChangeSize, useTextSize } from "../text/marking";
import { documentsIn, letter } from "./content";
import { useAnswers, useAtThumb, useChat, useFocus } from "./context";
import { isOpen } from "./flow";
import { Answered } from "./Responses";

const DOCUMENTS = "documents";

/** One of the responses, or the conversation, or the documents beside it. */
export function TextSwitch({ className }: { className?: string }) {
  const { flow, order, content } = useChat();
  const documents = documentsIn(content);
  const compares = order.length > 1;
  const shown = useFocus((f) => (f.documents ? DOCUMENTS : f.response));
  if (!compares && !documents) return null;
  return (
    <Segmented
      aria-label="What to read"
      className={className}
      value={compares || shown === DOCUMENTS ? shown : "all"}
      onChange={(value) => {
        if (value === DOCUMENTS) flow.showDocuments(true);
        else if (compares) flow.read(value);
        else flow.showDocuments(false);
      }}
      options={[
        ...(compares
          ? order.map((r, i) => ({
              value: `responses/${r.id}`,
              title: `Response ${letter(i)}`,
              label: (
                <>
                  <span className="font-[640] text-body">{letter(i)}</span>
                  <Answered part={`responses/${r.id}`} />
                </>
              ),
            }))
          : [{ value: "all", label: "Chat" }]),
        ...(documents
          ? [{ value: DOCUMENTS, label: content.context.length ? "Documents" : "Reference" }]
          : []),
      ]}
    />
  );
}

export function ReadingBar({
  steps,
  comparing,
  onComparing,
  onFormatted,
  onJudge,
}: {
  /** There is something to go through, one after the other. */
  steps: boolean;
  /** Whether words that differ are marked. Nothing where there is nothing to compare. */
  comparing?: boolean;
  onComparing: () => void;
  onFormatted: () => void;
  /** The questions about everything are next: they are in the panel. */
  onJudge: () => void;
}) {
  const { flow, formatted } = useChat();
  const { size, change } = useTextSize();
  const judge = useFocus((f) => (f.part === "item" ? f.move : 0));
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when somebody got there
  useEffect(() => {
    if (judge) onJudge();
  }, [judge]);
  const [open, all] = useAnswers((a) => {
    const applying = flow.parts.flatMap((p) => flow.asks(p));
    const required = applying.filter((x) => x.question.required);
    const asks = required.length ? required : applying;
    return `${asks.filter((x) => isOpen(x, a)).length} ${asks.length}`;
  }).split(" ");
  const grading = useGrading();
  return (
    <div className="flex h-15 shrink-0 items-center gap-1.5 px-3 text-ink-2">
      {!grading && <TextSwitch className="flex-1 [&>button]:pointer-coarse:h-10" />}
      {grading && (
        <>
          <IconButton
            icon={ChevronUp}
            label="Previous step"
            size="md"
            onClick={() => flow.step(-1)}
          />
          <IconButton icon={ChevronDown} label="Next step" size="md" onClick={() => flow.step(1)} />
          {grading}
        </>
      )}
      {steps && !grading && (
        <>
          <IconButton
            icon={ChevronUp}
            label="Previous part"
            size="md"
            onClick={() => flow.step(-1)}
          />
          <IconButton icon={ChevronDown} label="Next part" size="md" onClick={() => flow.step(1)} />
          <span className="num flex-1 whitespace-nowrap px-1 text-caption">
            {Number(all) > 0 && `${Number(all) - Number(open)} of ${all} answered`}
          </span>
          {Number(open) > 0 && (
            <IconButton
              icon={ListChecks}
              label="Next open question"
              size="md"
              onClick={() => flow.nextOpen()}
            />
          )}
        </>
      )}
      <Menu
        side="top"
        trigger={
          <Button variant="ghost" size="sm" aria-label="How the text looks" className="w-11 px-0">
            <ALargeSmall aria-hidden />
          </Button>
        }
        items={[
          {
            label: "Larger text",
            icon: AArrowUp,
            disabled: !canChangeSize(size, 1),
            onSelect: () => change(1),
          },
          {
            label: "Smaller text",
            icon: AArrowDown,
            disabled: !canChangeSize(size, -1),
            onSelect: () => change(-1),
          },
          {
            label: formatted ? "Show every character" : "Show formatted text",
            icon: Pilcrow,
            onSelect: onFormatted,
          },
          comparing !== undefined && {
            label: comparing ? "Stop marking words that differ" : "Mark words that differ",
            icon: GitCompareArrows,
            onSelect: onComparing,
          },
        ]}
      />
    </div>
  );
}

/** The buttons of the question about every message, always at the same place below the thumb. */
function useGrading(): React.ReactNode {
  const { flow } = useChat();
  const readOnly = useEditor((s) => s.readOnly);
  const lead = useAtThumb();
  const at = useFocus((f) => f.part);
  const asked = flow.parts.find((p) => p.id === at)?.questions.find((a) => a.question === lead);
  const value = useAnswers((a) => asked && a.get(asked.key)?.value);
  const ended = useAnswers(() => !!flow.endBefore(flow.part!));
  if (!lead || !asked || readOnly || ended) return null;
  return (
    <fieldset aria-label={lead.title} data-ask={asked.key} className="flex flex-1 gap-1">
      {choicesOf(lead).map((c) => (
        <ChoiceButton
          key={c.name}
          pressed={value === c.value}
          onClick={() => flow.answer(asked, value === c.value ? null : c.value)}
          className="num h-11 flex-1 justify-center px-1 text-body pointer-coarse:px-1"
        >
          {c.name}
        </ChoiceButton>
      ))}
    </fieldset>
  );
}
