/**
 * What shows and how it looks: which text, where only one fits, the way from step to step on a
 * phone, where it lies below the thumb, and the looks of the text.
 */
import {
  AArrowDown,
  AArrowUp,
  ALargeSmall,
  ChevronDown,
  ChevronUp,
  GitCompareArrows,
  List,
  ListChecks,
  Pilcrow,
  UnfoldVertical,
} from "lucide-react";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton, Menu, Segmented, StateGlyph } from "@/ui";
import { canChangeSize, useTextSize } from "../text/marking";
import { setWhole, useWhole } from "./Body";
import { type ChatContent, documentsIn, isShort, letter } from "./content";
import { useAnswers, useChat, useFocus } from "./context";
import { isOpen } from "./flow";

const DOCUMENTS = "documents";

/** One of the responses, or the conversation, or the documents beside it. */
export function TextSwitch({
  className,
  place = "responses",
}: {
  className?: string;
  /** What the name of each response begins with, in a turn of a conversation another. */
  place?: string;
}) {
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
              value: `${place}/${r.id}`,
              title: `Response ${letter(i)}`,
              label: (
                <>
                  <span className="font-[640] text-body">{letter(i)}</span>
                  <Answered part={`${place}/${r.id}`} />
                </>
              ),
            }))
          : [{ value: "all", label: "Chat" }]),
        ...(documents ? [{ value: DOCUMENTS, label: besideOf(content) }] : []),
      ]}
    />
  );
}

/** What there is to read beside the conversation. */
function besideOf(content: ChatContent): string {
  if (content.context.length) return "Documents";
  return content.reference && !isShort(content) ? "Reference" : "Criteria";
}

/** Whether everything about a part has an answer. */
export function Answered({ part }: { part: string }) {
  const { flow } = useChat();
  const found = flow.parts.find((p) => p.id === part);
  const open = useAnswers((a) => !!found && flow.asks(found).some((x) => isOpen(x, a)));
  return found?.questions.length ? <StateGlyph state={open ? "todo" : "done"} /> : null;
}

export interface Looks {
  onFormatted: () => void;
  /** Whether words that differ are marked. Nothing where there is nothing to compare. */
  comparing?: boolean;
  onComparing?: () => void;
}

/** How the text looks. It is set once and stays so, so it needs no buttons of its own. */
export function TextMenu({
  onFormatted,
  comparing,
  onComparing = () => {},
  side,
}: Looks & { side?: "top" | "bottom" }) {
  const { formatted } = useChat();
  const { size, change } = useTextSize();
  const whole = useWhole((s) => s.on);
  const other = formatted ? "Show every character" : "Show formatted text";
  useShortcuts([
    { keys: "-", label: "Smaller text", group: "Reading", run: () => change(-1) },
    { keys: ["+", "="], label: "Larger text", group: "Reading", run: () => change(1) },
    { keys: "f", label: other, group: "Reading", run: onFormatted },
  ]);
  useShortcuts(
    [{ keys: "d", label: "Mark words that differ", group: "Reading", run: onComparing }],
    comparing !== undefined,
  );
  return (
    <Menu
      side={side}
      trigger={
        <Button variant="ghost" size="sm" aria-label="How the text looks" className="w-9 px-0">
          <ALargeSmall aria-hidden />
        </Button>
      }
      items={[
        {
          label: "Larger text",
          icon: AArrowUp,
          keys: "+",
          disabled: !canChangeSize(size, 1),
          onSelect: () => change(1),
        },
        {
          label: "Smaller text",
          icon: AArrowDown,
          keys: "-",
          disabled: !canChangeSize(size, -1),
          onSelect: () => change(-1),
        },
        {
          label: other,
          icon: Pilcrow,
          keys: "f",
          onSelect: onFormatted,
        },
        {
          label: whole ? "Cut long results" : "Show long results in full",
          icon: UnfoldVertical,
          onSelect: () => setWhole(!whole),
        },
        comparing !== undefined && {
          label: comparing ? "Stop marking words that differ" : "Mark words that differ",
          icon: GitCompareArrows,
          keys: "d",
          onSelect: onComparing,
        },
      ]}
    />
  );
}

export function ReadingBar({
  steps,
  onList,
  ...looks
}: Looks & {
  /** There is something to go through, one after the other. */
  steps: boolean;
  /** Opens the list of all steps, where there are many. */
  onList?: () => void;
}) {
  const { flow, order, content } = useChat();
  const isOne = order.length < 2 && !documentsIn(content);
  const open = useAnswers((a) => {
    const asks = flow.parts.flatMap((p) => flow.asks(p));
    return asks.some((x) => x.question.required && isOpen(x, a));
  });
  return (
    <div className="flex h-13 shrink-0 items-center gap-0.5 px-2 text-ink-2">
      <TextSwitch className="mr-1 min-w-0 flex-1 [&>button]:pointer-coarse:h-10" />
      {steps && <Step onList={onList} />}
      {isOne && !steps && <span className="flex-1" />}
      <IconButton
        icon={ListChecks}
        label="Next open question"
        size="md"
        disabled={!open}
        onClick={() => flow.nextOpen()}
      />
      <TextMenu {...looks} side="top" />
    </div>
  );
}

/** Which step the questions below are about, and the way to the others. */
export function Step({ onList }: { onList?: () => void }) {
  const { flow } = useChat();
  const all = flow.parts.filter((p) => /^(messages|turns)\/\d+$/.test(p.id));
  const at = useFocus((f) => all.findIndex((p) => p.id === f.message));
  const name = (
    <span className="num truncate">
      <span className="font-[620] text-ink">{all[Math.max(at, 0)]?.name}</span> of {all.length}
    </span>
  );
  return (
    <>
      {onList ? (
        <Button variant="ghost" icon={List} onClick={onList} className="min-w-0 px-2">
          {name}
        </Button>
      ) : (
        <span className="min-w-0 truncate px-2">{name}</span>
      )}
      <span className="flex-1" />
      <IconButton icon={ChevronUp} label="Previous step" size="md" onClick={() => flow.step(-1)} />
      <IconButton icon={ChevronDown} label="Next step" size="md" onClick={() => flow.step(1)} />
    </>
  );
}
