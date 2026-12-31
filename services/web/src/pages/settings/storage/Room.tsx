import { useState } from "react";
import { Link } from "react-router";
import { api, type Schemas } from "@/api/client";
import { bytes, plural } from "@/lib/format";
import { NO_WORKER, useNoWorker } from "@/shell/Jobs";
import { useOrg } from "@/shell/me";
import { Button, Section, Skeleton } from "@/ui";
import { Counted, whileCounting } from "../../projects/quality/shared";
import { Row, Rows } from "../parts";

type Part = Schemas["RoomPart"];
const SHOWN = 8;

/** What a part is, what to say about deleting it, and where that is done. */
function about(p: Part): { title: string; note: string; to?: string } {
  switch (p.kind) {
    case "dataset":
      return {
        title: p.name ?? "",
        note: `Dataset, ${plural(p.files, "file")} with previews`,
        to: `/datasets/${p.id}/settings`,
      };
    case "exports":
      return {
        title: `Exports of ${p.name}`,
        note: `${plural(p.files, "file")}. They stay until somebody deletes them`,
        to: `/projects/${p.id}/export`,
      };
    case "uploads":
      return {
        title: "Files for imports and samples",
        note: "What nothing uses is deleted after two days",
      };
    case "other":
      return {
        title: "Everything else",
        note: "Pictures in instructions, projects that you cannot open, and what is being deleted",
      };
    case "models":
      return {
        title: "Models that come with OpenAnnotate",
        note: "They would be downloaded again",
      };
    case "database":
      return {
        title: "Database",
        note: "Labels, history and the maps of datasets, of all organizations on this server",
      };
  }
}

/** Says what fills the disk, the biggest first, and leads to where it can be deleted. */
export function Room() {
  const org = useOrg();
  const [all, setAll] = useState(false);
  const { data } = api.useQuery(
    "get",
    "/orgs/{org_id}/storage/room",
    { params: { path: { org_id: org.id } } },
    whileCounting,
  );
  const hasNoWorker = useNoWorker();
  if (!data) return null;
  const shown = all ? data.parts : data.parts.slice(0, SHOWN);
  return (
    <Section
      title="What takes room"
      description={
        data.computed_at && (
          <>
            {bytes(data.bytes)} of files are stored here
            {data.free != null &&
              data.total != null &&
              `, and ${bytes(data.free)} of ${bytes(data.total)} are free on the disk`}
            . Files in your buckets do not count.
          </>
        )
      }
    >
      {!data.computed_at ? (
        data.refresh_error ? (
          <p className="text-bad text-small">
            The files could not be counted. {data.refresh_error}
          </p>
        ) : hasNoWorker ? (
          <p className="text-ink-3 text-small">{NO_WORKER}</p>
        ) : (
          <Skeleton className="h-40" />
        )
      ) : (
        <>
          <Rows label="What takes room">
            {shown.map((p) => (
              <Row
                key={`${p.kind} ${p.id}`}
                {...about(p)}
                aside={<span className="num font-[560]">{bytes(p.bytes)}</span>}
              />
            ))}
          </Rows>
          {data.parts.length > shown.length && (
            <Button className="mt-3" onClick={() => setAll(true)}>
              Show all {data.parts.length}
            </Button>
          )}
          <div className="mt-4 space-y-1 text-ink-3 text-small">
            {data.trained_models > 0 && (
              <p>
                {plural(data.trained_models, "trained model")}{" "}
                {data.trained_models === 1 ? "is" : "are"} kept on the model server and can be
                deleted under{" "}
                <Link to="/settings/models" className="text-accent-ink underline">
                  Models
                </Link>
                .
              </p>
            )}
            <Counted of={data} />
          </div>
        </>
      )}
    </Section>
  );
}
