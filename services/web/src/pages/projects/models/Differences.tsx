/** Where people and a model part: what is mixed up most. */
import { count } from "@/lib/format";
import { RankedBars, Section } from "@/ui";
import type { FirstPass } from "./words";

export function Differences({ found }: { found: FirstPass }) {
  const compared = found.questions.filter((q) => q.compared > 0);
  const [first] = compared;
  if (!first || !found.mistakes.length) return null;
  const isOne = compared.length === 1;
  const said = (value: string | null) => (value === null ? "nothing" : `“${value}”`);
  return (
    <Section
      title="What it mixes up"
      about="In all that was compared, however sure it was."
      note={
        isOne &&
        `${count(first.agreed)} of ${count(first.compared)} right${first.left_open ? `, ${count(first.left_open)} open` : ""}`
      }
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
  );
}
