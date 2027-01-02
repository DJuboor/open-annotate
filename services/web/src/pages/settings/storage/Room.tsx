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
        note: plural(p.files, "file"),
        to: `/projects/${p.id}/export`,
      };
    case "uploads":
      return {
        title: "Imports and samples",
        note: "Deleted after two days without use",
      };
    case "other":
      return {
        title: "Other",
        note: "Pictures in instructions, projects you cannot open, and what is being deleted",
      };
    case "models":
      return {
        title: "Included models",
        note: "",
      };
    case "database":
      return {
        title: "Database",
        note: "Labels, history and maps, of all organizations on this server",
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
      title="Used space"
      about="Files in your buckets do not count."
      note={
        data.computed_at &&
        `${bytes(data.bytes)}${data.free != null && data.total != null ? ` · ${bytes(data.free)} of ${bytes(data.total)} free` : ""}`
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
          <Rows label="Used space">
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
                {plural(data.trained_models, "trained model")} on the model server, to delete under{" "}
                <Link to="/settings/models" className="text-accent-ink underline">
                  Models
                </Link>
              </p>
            )}
            <Counted of={data} />
          </div>
        </>
      )}
    </Section>
  );
}
