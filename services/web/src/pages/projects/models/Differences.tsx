/** Where people and a model part: what is mixed up, and how often for each question. */
import { cn } from "@/lib/cn";
import { count, percent } from "@/lib/format";
import { whenSame } from "@/lib/labels";
import { useProject } from "@/shell/project";
import { RankedBars, Section } from "@/ui";
import type { FirstPass } from "./words";

export function Differences({ found }: { found: FirstPass }) {
  const same = whenSame(useProject().label_schema);
  const also = (words: string) => (same ? `${words}. ${same}` : words);
  const compared = found.questions.filter((q) => q.compared > 0);
  const isOne = compared.length === 1;
  if (!compared.length || (isOne && !found.mistakes.length)) return null;
  const share = (q: (typeof compared)[number]) => q.agreed / q.compared;
  const said = (value: string | null) => (value === null ? "nothing" : `“${value}”`);
  return (
    <div className={cn("mt-12 grid gap-x-14 gap-y-12", !isOne && "lg:grid-cols-2")}>
      {found.mistakes.length > 0 && (
        <Section
          title="What it mixes up"
          description={
            isOne
              ? also(
                  `It was right about ${count(compared[0]!.agreed)} of all ${count(compared[0]!.compared)} that were compared, however sure it was${compared[0]!.left_open ? `, and left ${count(compared[0]!.left_open)} open` : ""}`,
                )
              : "In all that was compared, however sure it was"
          }
          className="mt-0"
        >
          <RankedBars
            label="Most frequent differences"
            rows={found.mistakes.map((m) => ({
              id: `${m.class_id} ${m.model} ${m.people}`,
              name: (
                <span title={`${m.name}: ${said(m.model)}, people ${said(m.people)}`}>
                  {said(m.model)}, people {said(m.people)}
                  {!isOne && <span className="text-ink-3"> · {m.name}</span>}
                </span>
              ),
              value: m.count,
            }))}
          />
        </Section>
      )}
      {!isOne && (
        <Section
          title="By question"
          description={also("How often both gave the same answer")}
          className="mt-0"
        >
          <RankedBars
            label="Agreement for each question"
            max={1}
            format={(v) => percent(v)}
            rows={compared
              .toSorted((a, b) => share(a) - share(b))
              .map((q) => ({
                id: q.class_id,
                name: <span title={q.name}>{q.name}</span>,
                value: share(q),
                note: q.left_open
                  ? `of ${q.compared}, ${q.left_open} left open`
                  : `of ${q.compared}`,
              }))}
          />
        </Section>
      )}
    </div>
  );
}
