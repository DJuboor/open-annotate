import { Cloud, Plus } from "lucide-react";
import { api } from "@/api/client";
import { plural } from "@/lib/format";
import { useCan, useOrg } from "@/shell/me";
import { Ago, Badge, ButtonLink, Cover, Empty, LoadError, Skeleton, Waiting } from "@/ui";
import { Row, Rows, SettingsPage } from "./parts";
import { STORES } from "./storage/access";
import { type Connection, storeOf } from "./storage/form";
import { Room } from "./storage/Room";

/** The buckets of the organization, whose files are labeled where they are. */
export default function Storage() {
  const org = useOrg();
  const manages = useCan("integrations.manage");
  const params = { path: { org_id: org.id } };
  const { data, error, refetch } = api.useQuery("get", "/orgs/{org_id}/storage", { params });
  const { data: datasets = [] } = api.useQuery("get", "/orgs/{org_id}/datasets", { params });
  const add = (
    <ButtonLink variant="primary" icon={Plus} to="/settings/storage/new">
      Connect a bucket
    </ButtonLink>
  );
  return (
    <SettingsPage
      title="Storage"
      state={
        !!data?.length &&
        `Files in ${plural(data.length, "bucket")} are labeled where they are. OpenAnnotate only reads them.`
      }
      actions={!!data?.length && add}
    >
      {error && !data ? (
        <LoadError error={error} retry={refetch} />
      ) : !data ? (
        <Waiting>
          <div className="space-y-6 pt-2">
            {[0, 1].map((i) => (
              <div key={i} className="flex items-center gap-4">
                <Skeleton className="h-16 w-24 rounded-sm" />
                <Skeleton className="w-60" />
              </div>
            ))}
          </div>
        </Waiting>
      ) : data.length ? (
        <Rows label="Connected buckets">
          {data.map((b) => {
            const readers = datasets.filter((d) => d.storage_connection_id === b.id);
            return (
              <Row
                key={b.id}
                to={`/settings/storage/${b.id}`}
                picture={
                  readers.length ? (
                    <Cover
                      looks={readers.flatMap((d) => d.covers)}
                      className="h-16 w-24 rounded-sm max-sm:h-12 max-sm:w-16"
                    />
                  ) : (
                    <span className="grid h-16 w-24 shrink-0 place-items-center rounded-sm bg-pressed text-ink-4 max-sm:h-12 max-sm:w-16">
                      <Cloud className="size-6" aria-hidden />
                    </span>
                  )
                }
                title={b.name}
                note={
                  <>
                    {[b.bucket, b.prefix.replace(/\/$/, "")].filter(Boolean).join("/")},{" "}
                    {STORES[storeOf(b)].name}
                    <span className="block">
                      {b.dataset_count
                        ? plural(b.dataset_count, "dataset reads from it", "datasets read from it")
                        : "No dataset reads from it yet"}
                    </span>
                    {b.problem && <span className="block text-bad">{b.problem}</span>}
                  </>
                }
                aside={<LastCheck bucket={b} />}
              />
            );
          })}
        </Rows>
      ) : (
        <Empty icon={Cloud} title="No buckets connected" action={add}>
          Connect Amazon S3, a compatible store, Google Cloud Storage or Azure, and label files
          where they are. Without one, files that people upload are kept on this server.
        </Empty>
      )}
      {manages && <Room />}
    </SettingsPage>
  );
}

/** Whether it worked when it was last tried: by somebody, by an import, or by the daily check. */
function LastCheck({ bucket: b }: { bucket: Connection }) {
  if (!b.checked_at) return <Badge>Not tried yet</Badge>;
  return (
    <>
      <span className="text-ink-3">
        <Ago value={b.checked_at} />
      </span>
      <Badge tone={b.problem ? "bad" : "good"}>{b.problem ? "Does not work" : "Works"}</Badge>
    </>
  );
}
