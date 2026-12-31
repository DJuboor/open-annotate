import { Plus, Webhook as WebhookIcon } from "lucide-react";
import { useState } from "react";
import { api, type Schemas } from "@/api/client";
import { plural } from "@/lib/format";
import { useOrg } from "@/shell/me";
import { Ago, Badge, Button, Empty, LoadError, Skeleton, Waiting } from "@/ui";
import { Row, Rows, SettingsPage } from "./parts";
import { NewWebhook } from "./webhooks/NewWebhook";
import { addressOf, arrived } from "./webhooks/words";

type Hook = Schemas["WebhookOut"];

/** Addresses that hear about it when something happens here. */
export default function Webhooks() {
  const org = useOrg();
  const [adding, setAdding] = useState(false);
  const path = { params: { path: { org_id: org.id } } };
  const { data, error, refetch } = api.useQuery("get", "/orgs/{org_id}/webhooks", path);
  const { data: projects } = api.useQuery("get", "/orgs/{org_id}/projects", path);
  const { data: types } = api.useQuery("get", "/webhook-events");
  const add = (
    <Button variant="primary" icon={Plus} onClick={() => setAdding(true)}>
      New webhook
    </Button>
  );
  const on = data?.filter((h) => h.enabled).length ?? 0;
  const eventsOf = (h: Hook) =>
    h.events.length === types?.length
      ? "Everything that happens"
      : h.events.map((e) => types?.find((t) => t.name === e)?.description ?? e).join(". ");
  const projectOf = (h: Hook) =>
    h.project_id
      ? `In ${projects?.find((p) => p.id === h.project_id)?.name ?? "an archived project"}`
      : "In all projects";

  return (
    <SettingsPage
      title="Webhooks"
      state={
        !!data?.length &&
        (on
          ? `${plural(on, "address hears", "addresses hear")} about it when something happens here.`
          : "All of them are off, so nothing is sent.")
      }
      actions={!!data?.length && add}
    >
      {error && !data ? (
        <LoadError error={error} retry={refetch} />
      ) : !data ? (
        <Waiting>
          <div className="space-y-7 pt-3">
            {[0, 1].map((i) => (
              <div key={i} className="space-y-2">
                <Skeleton className="w-60" />
                <Skeleton className="w-2/5" />
              </div>
            ))}
          </div>
        </Waiting>
      ) : data.length ? (
        <Rows label="Webhooks">
          {data.map((h) => {
            const { host, path } = addressOf(h.url);
            return (
              <Row
                key={h.id}
                to={`/settings/webhooks/${h.id}`}
                title={
                  <span title={h.url}>
                    {host}
                    <span className="font-normal text-ink-3">{path}</span>
                  </span>
                }
                note={
                  <>
                    {eventsOf(h)}
                    <span className="block">{projectOf(h)}</span>
                  </>
                }
                aside={<LastDelivery hook={h} />}
              />
            );
          })}
        </Rows>
      ) : (
        <Empty icon={WebhookIcon} title="No webhooks yet" action={add}>
          A webhook sends a signed message to an address of yours as soon as something happens, for
          example to start training when an export is ready.
        </Empty>
      )}
      {adding && <NewWebhook onClose={() => setAdding(false)} />}
    </SettingsPage>
  );
}

function LastDelivery({ hook }: { hook: Hook }) {
  if (!hook.enabled) return <Badge>Off</Badge>;
  if (!hook.last_delivery_at) return <Badge>Nothing sent yet</Badge>;
  return (
    <>
      <span className="text-ink-3">
        <Ago value={hook.last_delivery_at} />
      </span>
      {arrived(hook) ? <Badge tone="good">Arrived</Badge> : <Badge tone="bad">Failed</Badge>}
    </>
  );
}
