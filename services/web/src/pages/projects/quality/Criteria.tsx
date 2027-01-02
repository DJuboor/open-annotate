/** Criteria that came with single items, and that people read differently. */
import type { Schemas } from "@/api/client";
import { count, firstName, plural } from "@/lib/format";
import { useProject } from "@/shell/project";
import { Section } from "@/ui";
import { answerText } from "../tasks/words";
import { NamedLink, useFew } from "./shared";

type Readings = Schemas["CriteriaReadings"];

export function DisputedCriteria({ of: { compared, differ, worst } }: { of: Readings }) {
  const { few, more } = useFew(worst);
  return (
    <Section
      title="Disputed criteria"
      about="People read these differently, so they are worth writing anew."
      note={`${count(differ)} of ${count(compared)}`}
    >
      <ul className="divide-y divide-line border-t">
        {few.map((c) => (
          <Disputed key={`${c.class_id} ${c.criterion}`} of={c} />
        ))}
      </ul>
      {more}
    </Section>
  );
}

function Disputed({ of: c }: { of: Schemas["DisputedCriterion"] }) {
  const { label_schema } = useProject();
  const question = label_schema.questions?.find((q) => q.id === c.class_id);
  return (
    <li className="grid grid-cols-[minmax(0,1fr)] gap-x-10 gap-y-2 py-4 md:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <div>
        <p className="line-clamp-4 text-pretty text-body" title={c.criterion}>
          {c.criterion}
        </p>
        <p className="num mt-1 text-ink-3 text-small">
          {c.differ} of {plural(c.pairs, "time")}
          {c.items > 1 && `, ${plural(c.items, "item")}`}
        </p>
      </div>
      <ul className="space-y-1.5 text-small">
        {c.examples.map((e) => (
          <li key={e.task_id} className="break-words">
            <NamedLink to={`/tasks/${e.task_id}`}>{e.key}</NamedLink>
            <span className="text-ink-2">
              {e.response && `, ${e.response}`}
              {": "}
              {e.said
                .map(
                  (s) =>
                    `${s.user ? firstName(s.user.name) : "Somebody"} ${answerText(question, s.value)}`,
                )
                .join(", ")}
            </span>
          </li>
        ))}
      </ul>
    </li>
  );
}
