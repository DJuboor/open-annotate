import { ChevronDown, ChevronUp, Download, ScrollText } from "lucide-react";
import { useState } from "react";
import { api } from "@/api/client";
import { useAddress } from "@/lib/address";
import { date, LOCALE } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { useOrg } from "@/shell/me";
import {
  Ago,
  Button,
  Code,
  Empty,
  Field,
  FilterBar,
  IconButton,
  Input,
  LoadError,
  Menu,
  Sheet,
  Skeleton,
  toggled,
  Waiting,
} from "@/ui";
import { useProjects } from "../datasets/data";
import { Log } from "./audit/Log";
import { actorName, EventText, isForgotten, useNames } from "./EventText";
import { ACTIONS, type AuditEvent, actionName } from "./happened";
import { SettingsPage } from "./parts";

const PERIODS: Record<string, { name: string; days: number }> = {
  today: { name: "Today", days: 0 },
  "7": { name: "Last 7 days", days: 7 },
  "30": { name: "Last 30 days", days: 30 },
  "90": { name: "Last 90 days", days: 90 },
};

/** Midnight here, some days before today. */
function midnight(daysAgo: number): string {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() - daysAgo);
  return day.toISOString();
}

/** The filters in the address, and what they mean for the server. */
function useAuditFilter() {
  const address = useAddress();
  const period = PERIODS[address.one("period") ?? ""];
  const from = address.one("from");
  const to = address.one("to");
  const after = to ? new Date(`${to}T00:00:00`) : null;
  after?.setDate(after.getDate() + 1); // the last day counts as well
  const actions = address.many("action");
  return {
    ...address,
    actions,
    from,
    to,
    period,
    person: address.one("person"),
    project: address.one("project"),
    query: {
      action: actions.length ? actions : undefined,
      actor_id: address.one("person") ?? undefined,
      project_id: address.one("project") ?? undefined,
      since: period
        ? midnight(period.days)
        : from
          ? new Date(`${from}T00:00:00`).toISOString()
          : undefined,
      until: after?.toISOString(),
    },
  };
}

/** Who did what, when and from where. */
export default function Audit() {
  const org = useOrg();
  const names = useNames();
  const { one, set, openPanel, closePanel, query, ...filter } = useAuditFilter();
  const events = api.useInfiniteQuery(
    "get",
    "/orgs/{org_id}/audit",
    { params: { path: { org_id: org.id }, query: { ...query, limit: 100 } } },
    {
      pageParamName: "after",
      initialPageParam: null as string | null,
      getNextPageParam: (last) => last.next,
    },
  );
  const members = api.useQuery("get", "/orgs/{org_id}/members", {
    params: { path: { org_id: org.id } },
  });
  const projects = useProjects(org.id).data;
  const rows = events.data?.pages.flatMap((p) => p.items) ?? [];
  const open = rows.find((e) => e.id === one("event"));
  const isFiltered = Object.values(query).some(Boolean);
  const clear = () =>
    set({ person: null, project: null, action: null, period: null, from: null, to: null });

  function move(by: number) {
    const next = rows[rows.findIndex((e) => e.id === open?.id) + by];
    if (next) set({ event: next.id });
  }

  function download(kind: "csv" | "jsonl") {
    const wanted = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) {
      for (const v of [value].flat()) if (v) wanted.append(name, v);
    }
    window.location.assign(`/api/v1/orgs/${org.id}/audit.${kind}?${wanted}`);
  }

  // Members have a name here. Somebody who left is known from what they did.
  const personName = (id: string) =>
    members.data?.find((m) => m.user.id === id)?.user.name ??
    (rows[0]?.actor_id === id ? actorName(rows[0]) : names.personById(id));

  const last = isFiltered ? undefined : rows[0];
  return (
    <SettingsPage
      title="Audit log"
      state={
        <>
          {last && (
            <>
              Last entry <Ago value={last.created_at} />, by {actorName(last)}.{" "}
            </>
          )}
          Every change to people, access, projects and data is here, and stays.
        </>
      }
      actions={
        <Menu
          trigger={<Button icon={Download}>Download</Button>}
          items={[
            { heading: isFiltered ? "What the filters show" : "The whole log" },
            { label: "For a spreadsheet (CSV)", onSelect: () => download("csv") },
            { label: "For log software (JSON lines)", onSelect: () => download("jsonl") },
          ]}
        />
      }
    >
      <div className="mb-3">
        <FilterBar
          filters={[
            {
              id: "person",
              name: "Person",
              value: filter.person && personName(filter.person),
              onClear: () => set({ person: null }),
              choices: {
                options: (members.data ?? []).map((m) => ({
                  value: m.user.id,
                  text: m.is_service
                    ? `${m.user.name} (API key)`
                    : `${m.user.name} ${m.user.email}`,
                  label: m.is_service ? `${m.user.name} (API key)` : m.user.name,
                })),
                chosen: filter.person ? [filter.person] : [],
                onPick: (person) => set({ person }),
              },
            },
            {
              id: "project",
              name: "Project",
              value:
                filter.project &&
                (projects?.find((p) => p.id === filter.project)?.name ??
                  rows.find((e) => e.target_id === filter.project)?.target_name ??
                  "One that is archived or gone"),
              onClear: () => set({ project: null }),
              choices: {
                options: (projects ?? []).map((p) => ({ value: p.id, text: p.name })),
                chosen: filter.project ? [filter.project] : [],
                onPick: (project) => set({ project }),
              },
            },
            {
              id: "action",
              name: "What",
              value: filter.actions.length ? filter.actions.map(actionName).join(", ") : null,
              onClear: () => set({ action: null }),
              choices: {
                options: ACTIONS.flatMap(({ actions }) =>
                  Object.entries(actions).map(([id, a]) => ({ value: id, text: a.name })),
                ),
                chosen: filter.actions,
                many: true,
                onPick: (id) => set({ action: toggled(filter.actions, id) }),
              },
            },
            {
              id: "when",
              name: "When",
              value:
                filter.period?.name ??
                (filter.from || filter.to ? daysInWords(filter.from, filter.to) : null),
              onClear: () => set({ period: null, from: null, to: null }),
              edit: (close) => (
                <When
                  from={filter.from}
                  to={filter.to}
                  onChange={(changes) => {
                    set({ period: null, from: null, to: null, ...changes });
                    close();
                  }}
                />
              ),
            },
          ]}
        />
      </div>
      {events.error && !events.data ? (
        <LoadError error={events.error} retry={events.refetch} />
      ) : events.isPending ? (
        <Waiting>
          <div className="space-y-6 pt-4">
            {Array.from({ length: 8 }, (_, i) => (
              <div key={i} className="flex items-center gap-3">
                <Skeleton className="size-8 rounded-full" />
                <Skeleton className="w-3/5" />
              </div>
            ))}
          </div>
        </Waiting>
      ) : rows.length ? (
        <Log
          events={rows}
          names={names}
          current={open?.id}
          onOpen={(id) => openPanel({ event: id })}
          more={events.hasNextPage}
          loading={events.isFetchingNextPage}
          onMore={() => void events.fetchNextPage()}
        />
      ) : (
        <Empty
          icon={ScrollText}
          title={isFiltered ? "Nothing like this happened" : "Nothing has happened yet"}
          action={isFiltered && <Button onClick={clear}>Clear the filters</Button>}
        />
      )}
      {open && (
        <Details
          event={open}
          onMove={move}
          onPerson={(person) => {
            clear();
            set({ event: null, person });
          }}
          onClose={() => closePanel({ event: null })}
        />
      )}
    </SettingsPage>
  );
}

function daysInWords(from: string | null, to: string | null): string {
  const day = (value: string) => date(`${value}T12:00:00`);
  if (from && to) return from === to ? day(from) : `${day(from)} to ${day(to)}`;
  return from ? `Since ${day(from)}` : `Until ${day(to!)}`;
}

function When({
  from,
  to,
  onChange,
}: {
  from: string | null;
  to: string | null;
  onChange: (to: { period?: string; from?: string; to?: string }) => void;
}) {
  const [first, setFirst] = useState(from ?? "");
  const [last, setLast] = useState(to ?? "");
  const wrong = !!first && !!last && first > last;
  return (
    <>
      <ul className="p-1">
        {Object.entries(PERIODS)
          .sort(([, a], [, b]) => a.days - b.days)
          .map(([id, { name }]) => (
            <li key={id}>
              <button
                type="button"
                onClick={() => onChange({ period: id })}
                className="flex h-8 w-full items-center rounded-sm px-2 text-small hover:bg-hover pointer-coarse:h-11"
              >
                {name}
              </button>
            </li>
          ))}
      </ul>
      <form
        className="space-y-3 border-t p-3"
        onSubmit={(e) => {
          e.preventDefault();
          onChange({ from: first, to: last });
        }}
      >
        <div className="grid grid-cols-2 gap-2">
          <Field label="From">
            <Input type="date" size="sm" value={first} onChange={(e) => setFirst(e.target.value)} />
          </Field>
          <Field label="To">
            <Input type="date" size="sm" value={last} onChange={(e) => setLast(e.target.value)} />
          </Field>
        </div>
        {wrong && <p className="text-bad text-small">The first day is after the last day</p>}
        <Button type="submit" size="sm" className="w-full" disabled={wrong || !(first || last)}>
          Show these days
        </Button>
      </form>
    </>
  );
}

function Details({
  event,
  onMove,
  onPerson,
  onClose,
}: {
  event: AuditEvent;
  onMove: (by: 1 | -1) => void;
  /** Show everything that a person did. */
  onPerson: (id: string) => void;
  onClose: () => void;
}) {
  const names = useNames();
  // The filter lists members only, so this is also the way to people who left.
  const people = new Map<string, string>();
  if (event.actor_id) people.set(event.actor_id, actorName(event));
  if (event.target_type === "users" && event.target_id && event.target_name)
    people.set(event.target_id, event.target_name);
  useShortcuts([
    {
      keys: ["arrowdown", "j"],
      label: "Next entry",
      group: "Audit log",
      inSheet: true,
      run: () => onMove(1),
    },
    {
      keys: ["arrowup", "k"],
      label: "Previous entry",
      group: "Audit log",
      inSheet: true,
      run: () => onMove(-1),
    },
  ]);
  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      title={actionName(event.action)}
      actions={
        <>
          <IconButton icon={ChevronUp} label="Previous" keys="arrowup" onClick={() => onMove(-1)} />
          <IconButton icon={ChevronDown} label="Next" keys="arrowdown" onClick={() => onMove(1)} />
        </>
      }
    >
      <p className="text-body [overflow-wrap:anywhere]">
        <strong className="font-[600]">{actorName(event)}</strong>{" "}
        <EventText event={event} names={names} />.
      </p>
      <dl className="mt-5 grid grid-cols-[6rem_1fr] gap-y-2 text-small [&_dd]:[overflow-wrap:anywhere] [&_dt]:text-ink-3">
        <dt>When</dt>
        <dd>
          {new Date(event.created_at).toLocaleString(LOCALE, {
            dateStyle: "full",
            timeStyle: "long",
          })}
        </dd>
        <dt>Who</dt>
        <dd>{event.actor}</dd>
        <dt>From</dt>
        <dd>{event.ip ?? (isForgotten(event) ? "Not kept" : "The server itself")}</dd>
      </dl>
      {people.size > 0 && (
        <div className="mt-5 flex flex-wrap gap-2">
          {[...people].map(([id, name]) => (
            <Button key={id} size="sm" onClick={() => onPerson(id)}>
              Everything by {name}
            </Button>
          ))}
        </div>
      )}
      <h3 className="mt-6 mb-2 font-[600] text-body">As recorded</h3>
      <Code>
        {JSON.stringify(
          {
            action: event.action,
            target_type: event.target_type,
            target_id: event.target_id,
            ...event.detail,
          },
          null,
          2,
        )}
      </Code>
    </Sheet>
  );
}
