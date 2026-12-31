/** Who worked how much lately, and how well it held up. */
import { Download } from "lucide-react";
import { useState } from "react";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { count, duration, percent } from "@/lib/format";
import { dayHere } from "@/lib/period";
import { useProject } from "@/shell/project";
import {
  ButtonLink,
  type Column,
  DataTable,
  LoadError,
  Person,
  Section,
  Segmented,
  TextButton,
} from "@/ui";
import { tasksAt } from "../parts";

type Stats = Schemas["PersonStats"];

const COLUMNS: Column<Stats>[] = [
  {
    id: "person",
    header: "Person",
    width: "minmax(11rem,2fr)",
    cell: (p) => <Person user={p.user} />,
  },
  number("submitted", "Labeled", (p) => (p.submitted ? count(p.submitted) : "–")),
  number("reviewed", "Reviewed", (p) => (p.reviewed ? count(p.reviewed) : "–")),
  number("time", "Time", (p) => duration(p.active_ms)),
  // The page about people has these, also on a phone.
  {
    ...number("each", "Per task", (p) => (p.median_task_ms ? duration(p.median_task_ms) : "–")),
    phone: "hidden",
  },
  {
    ...number("accepted", "Accepted at once", (p) => percent(p.accepted_first_time)),
    phone: "hidden",
  },
  { ...number("agreement", "Agreement", (p) => percent(p.agreement)), phone: "hidden" },
];

function number(id: string, header: string, cell: (p: Stats) => string): Column<Stats> {
  return { id, header, width: "minmax(5.5rem,1fr)", align: "right", cell };
}

const FEW = 8;

export function Work() {
  const project = useProject();
  const { one, set } = useAddress();
  const [all, setAll] = useState(false);
  const days = one("days") === "7" ? 7 : 30;
  const since = dayHere(days - 1);
  const { data, error, refetch } = api.useQuery(
    "get",
    "/projects/{project_id}/stats",
    { params: { path: { project_id: project.id }, query: { since } } },
    { placeholderData: (before) => before },
  );
  const people = (data?.people ?? []).filter((p) => p.submitted + p.reviewed + p.skipped > 0);
  return (
    <Section
      title="Who worked on it"
      actions={
        <>
          <Segmented
            aria-label="Period"
            size="xs"
            value={String(days)}
            onChange={(v) => set({ days: v === "30" ? null : v })}
            options={[
              { value: "7", label: "7 days" },
              { value: "30", label: "30 days" },
            ]}
          />
          {people.length > 0 && (
            <ButtonLink
              reloadDocument
              to={`/api/v1/projects/${project.id}/stats.csv?since=${since}`}
              size="xs"
              icon={Download}
            >
              Every day as CSV
            </ButtonLink>
          )}
        </>
      }
    >
      {error && !data ? (
        <LoadError error={error} retry={refetch} className="py-6" />
      ) : (
        <div className="overflow-x-auto">
          <DataTable
            key={String(all)}
            label="Who worked on it"
            className="min-w-[44rem]"
            rows={all ? people : people.slice(0, FEW)}
            rowKey={(p) => p.user.id}
            to={(p) => tasksAt(project.id, { assignee: p.user.id })}
            columns={COLUMNS}
            loading={!data}
            empty={
              <p className="border-t py-3 text-ink-3 text-small">Nobody in the last {days} days.</p>
            }
          />
        </div>
      )}
      {!all && people.length > FEW && (
        <TextButton className="mt-3 text-small" onClick={() => setAll(true)}>
          Show all {count(people.length)}
        </TextButton>
      )}
    </Section>
  );
}
