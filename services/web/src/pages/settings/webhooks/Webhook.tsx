import { ChevronDown, ChevronUp, Send } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { ApiError, api, refresh, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { ago, dateTime } from "@/lib/format";
import { useLeaving } from "@/lib/leave";
import { useShortcuts } from "@/lib/shortcuts";
import { useOrg } from "@/shell/me";
import {
  Ago,
  Button,
  Code,
  confirm,
  DataTable,
  Empty,
  IconButton,
  LoadError,
  Notice,
  RowActions,
  SaveBar,
  Section,
  Sheet,
  Skeleton,
  Switch,
  toast,
  toastError,
  Waiting,
} from "@/ui";
import { Danger, Guide, SettingsPage } from "../parts";
import { WebhookFields, type WebhookValues } from "./form";
import { VERIFY } from "./NewWebhook";
import { addressOf, arrived } from "./words";

type Hook = Schemas["WebhookOut"];
type Delivery = Schemas["DeliveryOut"];

const BACK = { to: "/settings/webhooks", label: "Webhooks" };

/** One webhook: what it sent and what came back, then its settings. */
export default function Webhook() {
  const { webhookId = "" } = useParams();
  const org = useOrg();
  const { data, error, refetch } = api.useQuery("get", "/orgs/{org_id}/webhooks", {
    params: { path: { org_id: org.id } },
  });
  const hook = data?.find((h) => h.id === webhookId);
  if (hook) return <Opened key={hook.id} hook={hook} />;
  return (
    <SettingsPage title="Webhook" back={BACK}>
      {data || error ? (
        <LoadError
          error={data ? new ApiError(404, "not_found", "Not found") : error}
          retry={refetch}
        />
      ) : (
        <Waiting>
          <Skeleton className="h-60" />
        </Waiting>
      )}
    </SettingsPage>
  );
}

function stateOf(hook: Hook): string {
  if (!hook.enabled) return "Off. What happens in the meantime is not sent later either.";
  if (!hook.last_delivery_at) return "On, and nothing was sent yet.";
  const when = ago(hook.last_delivery_at);
  if (arrived(hook)) return `On. The last message arrived ${when}.`;
  const why = hook.last_status ? `was answered with ${hook.last_status}` : "got no answer";
  return `On, but the last message ${why}, ${when}.`;
}

function Opened({ hook }: { hook: Hook }) {
  const update = api.useMutation("put", "/webhooks/{webhook_id}", {
    onSuccess: () => refresh("/orgs/{org_id}/webhooks"),
    onError: toastError,
  });
  const { host, path: rest } = addressOf(hook.url);
  return (
    <SettingsPage
      title={host}
      back={BACK}
      state={
        <>
          <span className="block [overflow-wrap:anywhere]">{rest}</span>
          {stateOf(hook)}
        </>
      }
      actions={
        <span className="flex min-h-9 items-center gap-2.5 text-body">
          {hook.enabled ? "On" : "Off"}
          <Switch
            aria-label="Send messages"
            checked={hook.enabled}
            onChange={(enabled) =>
              update.mutate({
                params: { path: { webhook_id: hook.id } },
                body: { url: hook.url, events: hook.events, project_id: hook.project_id, enabled },
              })
            }
          />
        </span>
      }
    >
      <Deliveries hook={hook} />
      <Edit hook={hook} />
      <Section
        title="Check that a message is from here"
        description="Compute the signature with the secret you copied, and ignore an id that you have seen: a message can arrive twice."
      >
        <Guide title="Python for it" open={false}>
          <Code className="max-w-3xl">{VERIFY}</Code>
        </Guide>
      </Section>
      <Remove hook={hook} />
    </SettingsPage>
  );
}

const EVENT_TEST = "webhook.test";

function Deliveries({ hook }: { hook: Hook }) {
  const { one, set, openPanel, closePanel } = useAddress();
  const { data: types = [] } = api.useQuery("get", "/webhook-events");
  const deliveries = api.useInfiniteQuery(
    "get",
    "/webhooks/{webhook_id}/deliveries",
    { params: { path: { webhook_id: hook.id }, query: { limit: 50 } } },
    {
      pageParamName: "after",
      initialPageParam: null as string | null,
      getNextPageParam: (last) => last.next,
      // Something on its way is worth watching.
      refetchInterval: (q) =>
        q.state.data?.pages[0]?.items.some((d) => d.state === "queued") ? 2000 : 15_000,
    },
  );
  const rows = deliveries.data?.pages.flatMap((p) => p.items) ?? [];
  // The line at the top says how the last one went, so it changes with the first row.
  const last = rows[0] && `${rows[0].id} ${rows[0].attempted_at}`;
  const lastSeen = useRef(last);
  useEffect(() => {
    if (last !== lastSeen.current) void refresh("/orgs/{org_id}/webhooks");
    lastSeen.current = last;
  }, [last]);
  const again = () => refresh("/webhooks/{webhook_id}/deliveries", "/orgs/{org_id}/webhooks");
  const test = api.useMutation("post", "/webhooks/{webhook_id}/test", {
    onSuccess: again,
    onError: toastError,
  });
  const retry = api.useMutation("post", "/webhooks/{webhook_id}/deliveries/{delivery_id}/retry", {
    onSuccess: again,
    onError: toastError,
  });
  const resend = (d: Delivery) =>
    retry.mutate({ params: { path: { webhook_id: hook.id, delivery_id: d.id } } });
  const nameOf = (event: string) =>
    event === EVENT_TEST ? "Test" : (types.find((t) => t.name === event)?.description ?? event);
  const open = rows.find((d) => d.id === one("delivery"));
  const move = (by: number) => {
    const next = rows[rows.findIndex((d) => d.id === open?.id) + by];
    if (next) set({ delivery: next.id });
  };
  const keys = { group: "Deliveries", inSheet: true };
  useShortcuts(
    [
      { ...keys, keys: ["arrowdown", "j"], label: "Next delivery", run: () => move(1) },
      { ...keys, keys: ["arrowup", "k"], label: "Previous delivery", run: () => move(-1) },
    ],
    !!open,
  );
  const testButton = (
    <Button
      icon={Send}
      variant={rows.length ? "secondary" : "primary"}
      disabled={!hook.enabled}
      loading={test.isPending}
      onClick={() => test.mutate({ params: { path: { webhook_id: hook.id } } })}
    >
      Send a test
    </Button>
  );
  return (
    <Section
      title="Deliveries"
      description="The last 30 days. What does not arrive is tried again for about a day, less and less often."
      actions={rows.length > 0 && testButton}
    >
      <div className="-mx-3">
        <DataTable
          label="Deliveries"
          rows={rows}
          rowKey={(d) => d.id}
          loading={deliveries.isPending || deliveries.isFetchingNextPage}
          onEndReached={() => deliveries.hasNextPage && void deliveries.fetchNextPage()}
          onOpen={(d) => openPanel({ delivery: d.id })}
          current={open?.id}
          empty={
            <Empty title="Nothing sent yet" action={testButton} className="py-10">
              {hook.enabled
                ? "Send a test to see whether your program gets it."
                : "This webhook is off. Turn it on to send a test."}
            </Empty>
          }
          columns={[
            {
              id: "event",
              header: "What happened",
              width: "minmax(14rem,1.4fr)",
              cell: (d) => <span className="truncate font-medium">{nameOf(d.event)}</span>,
            },
            {
              id: "answer",
              header: "Answer",
              width: "minmax(14rem,1.6fr)",
              phone: "bare",
              cell: (d) => (
                <span className="truncate" title={d.error ?? undefined}>
                  <Outcome delivery={d} />
                </span>
              ),
            },
            {
              id: "when",
              header: "When",
              width: "7rem",
              phone: "bare",
              cell: (d) => <Ago value={d.attempted_at ?? d.created_at} />,
            },
            {
              id: "again",
              header: "",
              width: "7rem",
              align: "right",
              phone: "aside",
              cell: (d) => (
                <RowActions>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!hook.enabled || retry.isPending}
                    onClick={() => resend(d)}
                  >
                    {d.state === "queued" ? "Send now" : "Send again"}
                  </Button>
                </RowActions>
              ),
            },
          ]}
        />
      </div>
      {open && (
        <Sheet
          open
          onOpenChange={(on) => !on && closePanel({ delivery: null })}
          title={nameOf(open.event)}
          actions={
            <>
              <Button size="sm" disabled={!hook.enabled} onClick={() => resend(open)}>
                {open.state === "queued" ? "Send now" : "Send again"}
              </Button>
              <IconButton
                icon={ChevronUp}
                label="Previous"
                keys="arrowup"
                onClick={() => move(-1)}
              />
              <IconButton
                icon={ChevronDown}
                label="Next"
                keys="arrowdown"
                onClick={() => move(1)}
              />
            </>
          }
        >
          <dl className="grid grid-cols-[7rem_1fr] gap-y-2 text-small [&_dd]:[overflow-wrap:anywhere] [&_dt]:text-ink-3">
            <dt>Answer</dt>
            <dd>
              <Outcome delivery={open} />
            </dd>
            <dt>Happened</dt>
            <dd>{dateTime(open.created_at)}</dd>
            {open.attempted_at && (
              <>
                <dt>Last sent</dt>
                <dd>{dateTime(open.attempted_at)}</dd>
              </>
            )}
            <dt>Attempts</dt>
            <dd className="num">{open.attempts}</dd>
          </dl>
          <h3 className="mt-7 mb-2.5 font-[600] text-body">What was sent</h3>
          <Code>
            {JSON.stringify(
              {
                id: open.id,
                event: open.event,
                created_at: open.created_at,
                payload: open.payload,
              },
              null,
              2,
            )}
          </Code>
        </Sheet>
      )}
    </Section>
  );
}

/** "Arrived (200)", or what went wrong and when it is tried again. */
function Outcome({ delivery: d }: { delivery: Delivery }) {
  if (d.state === "delivered") return `Arrived, answered ${d.status_code}`;
  const why = d.error ?? (d.status_code ? `answered ${d.status_code}` : null);
  if (d.state === "failed") return <span className="text-bad">Given up: {why}</span>;
  if (!why) return <span className="text-ink-3">On its way</span>;
  const soon = new Date(d.next_at).getTime() < Date.now() + 45_000;
  return (
    <>
      <span className="text-bad">{why.endsWith("?") ? why : `${why}.`}</span>{" "}
      <span className="text-ink-3">Tried again {soon ? "in a moment" : ago(d.next_at)}</span>
    </>
  );
}

const valuesOf = (h: Hook): WebhookValues => ({
  url: h.url,
  events: h.events,
  project_id: h.project_id,
});

function Edit({ hook }: { hook: Hook }) {
  const [values, setValues] = useState(() => valuesOf(hook));
  const [changed, setChanged] = useState(false);
  useLeaving(changed ? "The changes to this webhook are not saved." : null);
  const update = api.useMutation("put", "/webhooks/{webhook_id}", {
    onSuccess: (saved) => {
      setValues(valuesOf(saved));
      setChanged(false);
      return refresh("/orgs/{org_id}/webhooks");
    },
  });
  const problem = update.error instanceof ApiError ? update.error : null;
  const urlError = problem?.field("url");
  return (
    <Section title="What it sends">
      <form
        className="max-w-3xl space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          update.mutate({
            params: { path: { webhook_id: hook.id } },
            body: { ...values, enabled: hook.enabled },
          });
        }}
      >
        <WebhookFields
          values={values}
          urlError={urlError}
          onChange={(next) => {
            setChanged(true);
            setValues(next);
          }}
        />
        {problem && !urlError && <Notice tone="bad">{problem.message}</Notice>}
        <SaveBar
          show={changed}
          saving={update.isPending}
          disabled={!values.events.length}
          onDiscard={() => {
            update.reset();
            setValues(valuesOf(hook));
            setChanged(false);
          }}
        >
          {values.events.length ? undefined : "Choose something to send"}
        </SaveBar>
      </form>
    </Section>
  );
}

function Remove({ hook }: { hook: Hook }) {
  const go = useNavigate();
  const remove = api.useMutation("delete", "/webhooks/{webhook_id}", {
    onSuccess: async () => {
      go("/settings/webhooks");
      toast("The webhook is deleted");
      await refresh("/orgs/{org_id}/webhooks");
    },
    onError: toastError,
  });
  async function ask() {
    const yes = await confirm({
      title: "Delete this webhook?",
      body: `Nothing is sent to ${hook.url} any more, and the list of deliveries goes with it. A new webhook has a new secret.`,
      action: "Delete webhook",
      danger: true,
    });
    if (yes) remove.mutate({ params: { path: { webhook_id: hook.id } } });
  }
  return (
    <Danger
      title="Delete this webhook"
      action={
        <Button className="text-bad" loading={remove.isPending} onClick={ask}>
          Delete webhook…
        </Button>
      }
    >
      Nothing is sent there any more, and the list of deliveries goes with it.
    </Danger>
  );
}
