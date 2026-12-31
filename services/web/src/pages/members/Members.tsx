import { FolderPlus, MoreHorizontal, UserPlus, Users, UsersRound } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { count, plural } from "@/lib/format";
import { PHONE, useMedia } from "@/lib/media";
import { useShortcuts } from "@/lib/shortcuts";
import { addToProject } from "@/pages/projects/membership";
import { ProjectChoice } from "@/pages/projects/parts";
import { useCan, useMe, useOrg } from "@/shell/me";
import {
  Ago,
  Avatar,
  Badge,
  Button,
  type Column,
  Cover,
  DataTable,
  Empty,
  IconButton,
  LoadError,
  Menu,
  OptionList,
  Page,
  Popover,
  RowActions,
  SearchInput,
  Select,
  SelectionBar,
  type Sort,
  search,
  Tabs,
  toast,
} from "@/ui";
import { RoleSelect, useRoles } from "../settings/rights";
import { useMemberActions } from "./actions";
import { type Invitation, Invitations } from "./Invitations";
import { Invite, PasswordLink } from "./Invite";
import { MemberSheet } from "./MemberSheet";
import { NO_TEAM, type Team, teamOptions, teamsOf } from "./teams";
import { sum, Weeks } from "./Weeks";

type Member = Schemas["MemberListed"];
type Project = Schemas["ProjectOut"];

const EVERYBODY = "everybody";
const INVITED = "invited";
const ALL_TEAMS = "all";

/** Who is in the organization. Everybody sees that; people with the right to change it do it here. */
export default function Members() {
  const org = useOrg();
  const manages = useCan("members.manage");
  const { roles, nameOf } = useRoles();
  const { one, set } = useAddress();
  const [inviting, setInviting] = useState(false);
  const [query, setQuery] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const path = { params: { path: { org_id: org.id } } };
  const members = api.useQuery("get", "/orgs/{org_id}/members", path);
  const invitations = api.useQuery("get", "/orgs/{org_id}/invitations", path, {
    enabled: manages,
  });
  useShortcuts([
    {
      keys: "/",
      label: "Search",
      group: "Members",
      run: () => box.current?.querySelector("input")?.focus(),
    },
  ]);
  const everybody = useMemo(() => members.data?.filter((m) => !m.is_service) ?? [], [members.data]);
  const teams = useMemo(() => teamsOf(everybody), [everybody]);
  const team = one("team");
  const people = team ? everybody.filter((m) => (m.team ?? NO_TEAM) === team) : everybody;
  const waiting = invitations.data ?? [];
  const role = one("role");
  const tab = one("tab") === INVITED && manages ? INVITED : (role ?? EVERYBODY);
  const held = roles
    .map((r) => ({ ...r, people: people.filter((m) => m.role === r.key).length }))
    .filter((r) => r.people > 0 || r.key === role);

  const label = (name: string, n?: number) => (
    <>
      {name}
      {n !== undefined && <span className="num font-normal text-ink-3">{count(n)}</span>}
    </>
  );
  const words = query.trim().toLowerCase();
  const found = waiting.filter((i) => i.email.toLowerCase().includes(words));
  const list = (
    <People
      key={org.id}
      people={people.filter((m) => !role || m.role === role)}
      teams={teams}
      query={query}
      loading={members.isPending}
      onShowAll={() => {
        setQuery("");
        set({ role: null, team: null });
      }}
    />
  );
  return (
    <Page
      title="Members"
      actions={
        <>
          {(teams.length > 0 || team) && (
            <Select
              aria-label="Team"
              className="w-44 max-sm:w-full"
              value={team ?? ALL_TEAMS}
              onChange={(to) => set({ team: to === ALL_TEAMS ? null : to, member: null })}
              options={[
                { value: ALL_TEAMS, label: "All teams" },
                ...teams.map((t) => ({ value: t.name, label: t.name })),
                ...(everybody.some((m) => !m.team) ? [{ value: NO_TEAM, label: "No team" }] : []),
              ]}
            />
          )}
          {everybody.length + waiting.length > 1 && (
            <div ref={box} className="flex max-sm:min-w-36 max-sm:flex-1 max-sm:basis-0">
              <SearchInput
                size="md"
                value={query}
                onChange={setQuery}
                placeholder="Search people"
                className="w-64 max-sm:w-full"
              />
            </div>
          )}
          {manages && (
            <Button variant="primary" icon={UserPlus} onClick={() => setInviting(true)}>
              Invite people
            </Button>
          )}
        </>
      }
    >
      {members.error && !members.data ? (
        <LoadError error={members.error} retry={members.refetch} />
      ) : (
        <Tabs
          value={tab}
          onChange={(to) =>
            set({
              tab: to === INVITED ? to : null,
              role: to === INVITED || to === EVERYBODY ? null : to,
              member: null,
            })
          }
          tabs={[
            {
              value: EVERYBODY,
              label: label("Everybody", members.data && people.length),
              content: (
                <>
                  {waiting.length > 0 && !query && (
                    <Waiting waiting={waiting} onShow={() => set({ tab: INVITED })} />
                  )}
                  {list}
                </>
              ),
            },
            ...held.map((r) => ({
              value: r.key,
              label: label(nameOf(r.key), r.people),
              content: list,
            })),
            ...(manages && (waiting.length > 0 || tab === INVITED)
              ? [
                  {
                    value: INVITED,
                    label: label("Invited", waiting.length),
                    content: waiting.length ? (
                      <Invitations waiting={found} />
                    ) : (
                      !invitations.isPending && (
                        <Empty
                          icon={UserPlus}
                          title="Nobody is invited"
                          action={<Button onClick={() => setInviting(true)}>Invite people</Button>}
                        >
                          People you invite are listed here until they join.
                        </Empty>
                      )
                    ),
                  },
                ]
              : []),
          ]}
        />
      )}
      {inviting && <Invite members={members.data ?? []} onClose={() => setInviting(false)} />}
    </Page>
  );
}

/** That some people have not joined, in one line that leads to them. */
function Waiting({ waiting, onShow }: { waiting: Invitation[]; onShow: () => void }) {
  const expired = waiting.filter((i) => new Date(i.expires_at) < new Date()).length;
  return (
    <div className="mb-6 flex items-center gap-3 rounded-md bg-sunken py-2 pr-2 pl-4">
      <p className="min-w-0 flex-1 text-body text-ink-2">
        <span className="font-[580] text-ink">{plural(waiting.length, "person", "people")}</span>{" "}
        invited and not here yet
        {expired > 0 && (
          <span className="text-warn">
            ,{" "}
            {expired === waiting.length
              ? "with links that have"
              : `${count(expired)} of them with a link that has`}{" "}
            expired
          </span>
        )}
      </p>
      <Button size="sm" variant="ghost" onClick={onShow}>
        Show
      </Button>
    </div>
  );
}

const ORDERS: Record<string, (m: Member) => number | string> = {
  name: (m) => m.user.name.toLowerCase(),
  work: (m) => sum(m.recent ?? []),
  seen: (m) => m.last_seen_at ?? "",
  team: (m) => m.team?.toLowerCase() ?? "",
};

function People({
  people,
  teams,
  query,
  loading,
  onShowAll,
}: {
  people: Member[];
  /** Of the organization. */
  teams: Team[];
  query: string;
  loading: boolean;
  onShowAll: () => void;
}) {
  const org = useOrg();
  const me = useMe();
  const manages = useCan("members.manage");
  const keys = useCan("keys.manage");
  const { roles, nameOf } = useRoles();
  const actions = useMemberActions();
  const isPhone = useMedia(PHONE);
  const { one, set, openPanel, closePanel } = useAddress();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [sort, setSort] = useState<Sort | null>(null);
  const { data: projects } = api.useQuery("get", "/orgs/{org_id}/projects", {
    params: { path: { org_id: org.id } },
  });
  const known = useMemo(() => new Map(projects?.map((p) => [p.id, p])), [projects]);
  const opensAll = (m: Member) =>
    !!roles.find((r) => r.key === m.role)?.permissions.includes("projects.all");

  const rows = useMemo(() => {
    const found = search(
      people.map((m) => ({ ...m, text: `${m.user.name} ${m.user.email} ${m.team ?? ""}` })),
      query,
    );
    if (!sort) return found;
    const by = ORDERS[sort.column]!;
    const way = sort.descending ? -1 : 1;
    return found.toSorted((a, b) => (by(a) < by(b) ? -way : by(a) > by(b) ? way : 0));
  }, [people, query, sort]);
  const seesWork = people.some((m) => m.recent);
  const most = useMemo(() => Math.max(1, ...people.flatMap((m) => m.recent ?? [])), [people]);
  const open = people.find((m) => m.user.id === one("member"));
  const chosen = people.filter((m) => selected.has(m.user.id));
  const canSelect = manages && people.length > 1;

  function move(by: number) {
    const at = rows.findIndex((m) => m.user.id === open?.user.id);
    const next = rows[at + by];
    if (next) set({ member: next.user.id });
  }

  const columns: (Column<Member> | false)[] = [
    {
      id: "name",
      header: "Person",
      width: "minmax(14rem,2.2fr)",
      sortable: true,
      cell: (m) => (
        <span className="flex min-w-0 items-center gap-3.5">
          <Avatar name={m.user.name} size="lg" />
          <span className="min-w-0">
            <span className="block truncate font-[580] text-body">
              {m.user.name}
              {m.user.id === me.id && <span className="ml-1.5 font-normal text-ink-3">you</span>}
            </span>
            <span className="block truncate font-normal text-ink-3 text-small">
              {isPhone ? [nameOf(m.role), m.team].filter(Boolean).join(" · ") : m.user.email}
            </span>
          </span>
        </span>
      ),
    },
    {
      id: "role",
      header: "Role",
      width: "10rem",
      phone: "hidden",
      cell: (m) =>
        actions.canChange(m) ? (
          <RowActions>
            <RoleSelect
              aria-label={`Role of ${m.user.name}`}
              size="sm"
              className="w-38"
              value={m.role}
              onChange={(to) => void actions.changeRole(m, to)}
            />
          </RowActions>
        ) : (
          <span className={manages ? "truncate text-ink-2 sm:pl-3" : "truncate"}>
            {nameOf(m.role)}
          </span>
        ),
    },
    teams.length > 0 && {
      id: "team",
      header: "Team",
      width: "minmax(5rem,0.7fr)",
      sortable: true,
      phone: "hidden",
      cell: (m) => <span className="truncate">{m.team}</span>,
    },
    seesWork && {
      id: "work",
      header: "Last four weeks",
      width: "11.5rem",
      sortable: true,
      phone: "aside",
      cell: (m) =>
        isPhone ? (
          <span className="block text-right">
            <span className="num block font-[580] text-body">{count(sum(m.recent ?? []))}</span>
            <span className="text-caption text-ink-3">in 4 weeks</span>
          </span>
        ) : (
          <Weeks days={m.recent ?? []} most={most} />
        ),
    },
    {
      id: "projects",
      header: "Projects",
      width: "9.5rem",
      phone: "hidden",
      cell: (m) =>
        opensAll(m) ? (
          <span className="text-ink-3">Every project</span>
        ) : m.project_count ? (
          <InProjects
            projects={m.project_ids.flatMap((id) => known.get(id) ?? [])}
            total={m.project_count}
          />
        ) : (
          <span className="text-ink-3">None yet</span>
        ),
    },
    {
      id: "seen",
      header: "Last seen",
      width: "7rem",
      sortable: true,
      phone: "hidden",
      cell: (m) => <Ago value={m.last_seen_at} />,
    },
    manages && {
      id: "mfa",
      header: "Two-step sign-in",
      width: "7.5rem",
      phone: "hidden",
      cell: (m) =>
        m.mfa_enabled ? (
          "On"
        ) : m.mfa_enabled === null ? (
          <span className="text-ink-3">Single sign-on</span>
        ) : org.two_step_required ? (
          <Badge tone="warn">Off</Badge>
        ) : (
          <span className="text-ink-3">Off</span>
        ),
    },
    // A row is opened to change it on a phone.
    manages &&
      !isPhone && {
        id: "actions",
        header: "",
        width: "2.5rem",
        align: "right",
        cell: (m) =>
          (actions.canChange(m) || m.user.id === me.id) && (
            <RowActions>
              <Menu
                trigger={<IconButton icon={MoreHorizontal} label={`Actions for ${m.user.name}`} />}
                items={[
                  ...(actions.canGetPassword(m)
                    ? [
                        {
                          label: "Copy a link for a new password",
                          onSelect: () => void actions.makePasswordLink(m),
                        },
                      ]
                    : []),
                  {
                    label: m.user.id === me.id ? "Leave the organization" : "Remove",
                    danger: true,
                    onSelect: () => void actions.remove(m),
                  },
                ]}
              />
            </RowActions>
          ),
      },
  ];

  return (
    <>
      <DataTable
        label="Members"
        rows={rows}
        rowKey={(m) => m.user.id}
        rowHeight={64}
        loading={loading}
        current={open?.user.id}
        onOpen={(m) => openPanel({ member: m.user.id })}
        selected={canSelect ? selected : undefined}
        onSelect={setSelected}
        sort={sort}
        onSort={setSort}
        columns={columns.filter((c) => c !== false)}
        empty={
          <Empty
            icon={Users}
            title={query ? `Nobody matches “${query}”` : "Nobody is in this list"}
            action={<Button onClick={onShowAll}>Show everybody</Button>}
          />
        }
      />
      {!loading && manages && (
        <p className="mt-5 text-ink-3 text-small">
          <Link to="/settings/roles" className="text-accent-ink hover:underline">
            What each role allows
          </Link>
          {keys && (
            <>
              . Programs have{" "}
              <Link to="/settings/api-keys" className="text-accent-ink hover:underline">
                API keys
              </Link>{" "}
              with roles of their own.
            </>
          )}
        </p>
      )}
      {open && (
        <MemberSheet
          key={open.user.id}
          member={open}
          projects={projects ?? []}
          teams={teams}
          actions={actions}
          onMove={move}
          onClose={() => closePanel({ member: null })}
        />
      )}
      {actions.passwordLink && (
        <PasswordLink {...actions.passwordLink} onClose={actions.forgetPasswordLink} />
      )}
      <SelectionBar selected={chosen.length} onClear={() => setSelected(new Set())}>
        <RoleSelect
          aria-label="Give the selected people a role"
          placeholder="Give a role"
          size="sm"
          className="w-36"
          value=""
          onChange={async (to) => {
            if (await actions.changeRoles(chosen.filter(actions.canChange), to))
              setSelected(new Set());
          }}
        />
        <ToProject
          projects={projects ?? []}
          people={chosen.filter((m) => !opensAll(m))}
          onDone={() => setSelected(new Set())}
        />
        <SetTeam
          teams={teams}
          onPick={async (team) => {
            if (await actions.setTeam(chosen, team)) setSelected(new Set());
          }}
        />
        <Button
          size="sm"
          variant="ghost"
          className="text-bad"
          onClick={async () => {
            if (await actions.removeAll(chosen.filter(actions.canChange))) setSelected(new Set());
          }}
        >
          Remove
        </Button>
      </SelectionBar>
    </>
  );
}

/** A few of the projects somebody is in, by a picture of each. */
function InProjects({ projects, total }: { projects: Project[]; total: number }) {
  return (
    <span className="flex items-center gap-2" title={projects.map((p) => p.name).join(", ")}>
      {projects.length > 0 && (
        <span className="flex gap-1">
          {projects.slice(0, 3).map((p) => (
            <Cover
              key={p.id}
              looks={p.covers.filter((look) => look.thumb_url)} // texts are too small here
              modality={p.modality}
              room={1}
              className="h-7 w-9 rounded-xs"
            />
          ))}
        </span>
      )}
      <span className="num text-ink-2">
        {total > projects.slice(0, 3).length && projects.length > 0
          ? `+${count(total - Math.min(projects.length, 3))}`
          : !projects.length && count(total)}
      </span>
    </span>
  );
}

function SetTeam({ teams, onPick }: { teams: Team[]; onPick: (team: string | null) => void }) {
  const [open, setOpen] = useState(false);
  const pick = (team: string) => {
    setOpen(false);
    onPick(team || null);
  };
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      side="top"
      className="w-72 p-0"
      trigger={
        <Button size="sm" icon={UsersRound}>
          Set team
        </Button>
      }
    >
      <OptionList
        className="max-h-80"
        placeholder={
          teams.length ? "Find a team or name a new one" : "Name a team, such as an office"
        }
        options={teams.length ? teamOptions(teams) : []}
        empty="Type the name of a team."
        onPick={pick}
        onCreate={pick}
        prefersNew
      />
    </Popover>
  );
}

function ToProject({
  projects,
  people,
  onDone,
}: {
  projects: Project[];
  people: Member[];
  onDone: () => void;
}) {
  const [open, setOpen] = useState(false);
  const may = useCan("project.manage");
  if (!may || !people.length || !projects.length) return null;
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      side="top"
      className="w-80 p-0"
      trigger={
        <Button size="sm" icon={FolderPlus}>
          Add to a project
        </Button>
      }
    >
      <OptionList
        className="max-h-80"
        placeholder="Search projects"
        options={projects.map((p) => ({
          value: p.id,
          text: p.name,
          label: <ProjectChoice project={p} />,
        }))}
        onPick={async (id) => {
          setOpen(false);
          const fresh = people.filter((m) => !m.project_ids.includes(id)).map((m) => m.user.id);
          const name = projects.find((p) => p.id === id)?.name;
          if (!fresh.length) return void toast(`They are in ${name} already`);
          if (!(await addToProject(id, fresh))) return;
          toast(`${plural(fresh.length, "person", "people")} added to ${name}`);
          onDone();
        }}
      />
    </Popover>
  );
}
