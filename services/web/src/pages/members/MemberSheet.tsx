import { ChevronDown, ChevronUp, Plus, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { api, type Schemas } from "@/api/client";
import { count, date, plural } from "@/lib/format";
import { dayHere } from "@/lib/period";
import { useShortcuts } from "@/lib/shortcuts";
import { addToProject, takeOut } from "@/pages/projects/membership";
import { ProjectChoice, tasksAt } from "@/pages/projects/parts";
import { useCan, useMe, useOrg } from "@/shell/me";
import {
  Ago,
  Avatar,
  Button,
  Cover,
  DailyColumns,
  IconButton,
  LoadError,
  OptionList,
  Popover,
  Sheet,
  Skeleton,
  Thumb,
  toast,
  Waiting,
} from "@/ui";
import { EventText, useNames } from "../settings/EventText";
import { aboutRole, RoleSelect, useRoles } from "../settings/rights";
import type { MemberActions } from "./actions";
import { type Team, TeamField } from "./teams";

type Member = Schemas["MemberListed"];
type Detail = Schemas["MemberDetail"];
type Project = Schemas["ProjectOut"];

const KEY = { group: "Members", inSheet: true };

/** One person: their role, what they did lately, and where they work. */
export function MemberSheet({
  member,
  projects,
  teams,
  actions,
  onMove,
  onClose,
}: {
  member: Member;
  projects: Project[];
  teams: Team[];
  actions: MemberActions;
  onMove: (by: 1 | -1) => void;
  onClose: () => void;
}) {
  const org = useOrg();
  const me = useMe();
  const isMe = member.user.id === me.id;
  const { nameOf, roles } = useRoles();
  const role = roles.find((r) => r.key === member.role);
  const seesDetail = member.recent !== null || isMe;
  const canAudit = useCan("audit.read");
  const manages = useCan("members.manage");
  useShortcuts([
    { ...KEY, keys: ["arrowdown", "j"], label: "Next person", run: () => onMove(1) },
    { ...KEY, keys: ["arrowup", "k"], label: "Previous person", run: () => onMove(-1) },
  ]);
  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      title={member.user.name}
      className="w-[min(34rem,calc(100vw-1.25rem))]"
      actions={
        <>
          <IconButton
            icon={ChevronUp}
            label="Previous person"
            keys="arrowup"
            onClick={() => onMove(-1)}
          />
          <IconButton
            icon={ChevronDown}
            label="Next person"
            keys="arrowdown"
            onClick={() => onMove(1)}
          />
        </>
      }
    >
      <div className="flex items-center gap-3.5">
        <Avatar name={member.user.name} size="lg" />
        <div className="min-w-0 text-small">
          <p className="select-all truncate text-body">{member.user.email}</p>
          <p className="text-ink-3">
            {member.last_seen_at ? (
              <>
                Last seen <Ago value={member.last_seen_at} />
              </>
            ) : (
              "Never signed in"
            )}
            , member since {date(member.created_at)}
            {member.mfa_enabled !== null &&
              `, two-step sign-in ${member.mfa_enabled ? "on" : "off"}`}
          </p>
        </div>
      </div>
      <div className="mt-6 flex items-center gap-4">
        {actions.canChange(member) ? (
          <RoleSelect
            aria-label={`Role of ${member.user.name}`}
            className="w-40 shrink-0"
            value={member.role}
            onChange={(to) => void actions.changeRole(member, to)}
          />
        ) : (
          <p className="shrink-0 font-[580] text-body">{nameOf(member.role)}</p>
        )}
        {role && <p className="text-pretty text-ink-2 text-small">{aboutRole(role)}</p>}
      </div>
      {(manages || member.team) && (
        <div className="mt-3 flex items-center gap-4">
          {manages ? (
            <TeamField
              aria-label={`Team of ${member.user.name}`}
              className="w-40 shrink-0"
              value={member.team}
              teams={teams}
              onChange={(team) => void actions.setTeam([member], team)}
            />
          ) : (
            <p className="font-[580] text-body">{member.team}</p>
          )}
          <p className="text-ink-2 text-small">Team</p>
        </div>
      )}
      {seesDetail && <Work member={member} role={role} projects={projects} />}
      {canAudit && <Changes userId={member.user.id} />}
      {(isMe || actions.canChange(member)) && (
        <div className="mt-10 flex flex-wrap gap-2">
          {actions.canGetPassword(member) && (
            <Button onClick={() => actions.makePasswordLink(member)}>
              Copy a link for a new password
            </Button>
          )}
          {member.mfa_enabled && !isMe && (
            <Button onClick={() => actions.turnOffTwoStep(member)}>
              Turn off two-step sign-in…
            </Button>
          )}
          <Button className="text-bad" onClick={() => actions.remove(member)}>
            {isMe ? `Leave ${org.name}` : `Remove from ${org.name}`}
          </Button>
        </div>
      )}
    </Sheet>
  );
}

function Part({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="mt-9">
      <div className="mb-2 flex min-h-8.5 items-center justify-between gap-3">
        <h3 className="font-[620] text-body">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

function Work({
  member,
  role,
  projects,
}: {
  member: Member;
  role: Schemas["RoleOut"] | undefined;
  projects: Project[];
}) {
  const org = useOrg();
  const { data, error, refetch } = api.useQuery("get", "/orgs/{org_id}/members/{user_id}", {
    params: { path: { org_id: org.id, user_id: member.user.id } },
  });
  if (error) return <LoadError error={error} retry={refetch} />;
  if (!data) {
    return (
      <Waiting>
        <Skeleton className="mt-8 h-44 w-full" />
        <Skeleton className="mt-6 h-24 w-full" />
      </Waiting>
    );
  }
  return (
    <>
      <Lately detail={data} />
      <Places member={member} detail={data} role={role} projects={projects} />
    </>
  );
}

function Lately({ detail }: { detail: Detail }) {
  const days = Array.from({ length: 28 }, (_, i) => dayHere(27 - i));
  const worked = new Map(detail.days.map((d) => [d.day, d]));
  const labeled = detail.days.reduce((all, d) => all + d.submitted, 0);
  const reviewed = detail.days.reduce((all, d) => all + d.reviewed, 0);
  const open = detail.open_tasks > 0 && `${plural(detail.open_tasks, "task")} open now`;
  if (!labeled && !reviewed) {
    return (
      <p className="mt-8 text-body text-ink-2">
        Nothing labeled or reviewed in the last four weeks. {open && `${open}.`}
      </p>
    );
  }
  return (
    <>
      <p className="num mt-9 font-[640] text-title">
        {labeled ? `${count(labeled)} labeled` : `${count(reviewed)} reviewed`}
      </p>
      <p className="num text-ink-2 text-small">
        {[
          labeled > 0 && reviewed > 0 && `${count(reviewed)} reviewed`,
          "In the last four weeks",
          open,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      <DailyColumns
        className="mt-5"
        title="Each day"
        height={120}
        days={days}
        series={
          [
            { name: "Labeled", values: days.map((d) => worked.get(d)?.submitted ?? 0) },
            {
              name: "Reviewed",
              values: days.map((d) => worked.get(d)?.reviewed ?? 0),
              look: "pale",
            },
          ].filter((s) => s.values.some(Boolean)) as Parameters<typeof DailyColumns>[0]["series"]
        }
      />
      {detail.latest.length > 0 && (
        <Part title="Finished last">
          <ul className="grid grid-cols-4 gap-2">
            {detail.latest.map((t) => (
              <li key={t.task_id}>
                <Link
                  to={`/tasks/${t.task_id}`}
                  className="block rounded-sm transition-[filter] hover:brightness-95"
                  aria-label={`Open the task ${t.stage === "review" ? "reviewed" : "labeled"} on ${date(t.finished_at)}`}
                >
                  <Thumb item={t.look} className="aspect-4/3 w-full rounded-sm" />
                  <span className="mt-1 block truncate text-caption text-ink-3">
                    <Ago value={t.finished_at} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </Part>
      )}
    </>
  );
}

/** The projects somebody works in, and putting them into another one. */
function Places({
  member,
  detail,
  role,
  projects,
}: {
  member: Member;
  detail: Detail;
  role: Schemas["RoleOut"] | undefined;
  projects: Project[];
}) {
  const { nameOf } = useRoles();
  const may = useCan("project.manage");
  const [adding, setAdding] = useState(false);
  const opensAll = role?.permissions.includes("projects.all");
  const others = projects.filter(
    (p) => !p.archived_at && !detail.projects.some((d) => d.id === p.id),
  );
  const first = member.user.name.split(" ")[0]!;
  return (
    <Part
      title="Projects"
      action={
        may &&
        !opensAll &&
        others.length > 0 && (
          <Popover
            open={adding}
            onOpenChange={setAdding}
            align="end"
            className="w-80 p-0"
            trigger={
              <Button size="sm" icon={Plus}>
                Add to a project
              </Button>
            }
          >
            <OptionList
              className="max-h-80"
              placeholder="Search projects"
              options={others.map((p) => ({
                value: p.id,
                text: p.name,
                label: <ProjectChoice project={p} />,
              }))}
              onPick={async (id) => {
                setAdding(false);
                if (await addToProject(id, [member.user.id])) {
                  toast(`${member.user.name} is in ${others.find((p) => p.id === id)?.name} now`);
                }
              }}
            />
          </Popover>
        )
      }
    >
      {opensAll ? (
        <p className="text-ink-2 text-small">
          The role {role?.name} opens every project
          {detail.projects.length ? ". Added by name to these:" : "."}
        </p>
      ) : (
        !detail.projects.length && (
          <p className="text-ink-2 text-small">
            In no project yet, so {first} has nothing to do here.
          </p>
        )
      )}
      <ul className="divide-y divide-line">
        {detail.projects.map((p) => {
          const known = projects.find((q) => q.id === p.id);
          return (
            <li key={p.id} className="flex items-center gap-3 py-2">
              <Cover
                looks={known?.covers ?? []}
                modality={known?.modality}
                room={1}
                className="h-10 w-13 rounded-[9px]"
              />
              <div className="min-w-0 flex-1 text-small">
                <Link
                  to={`/projects/${p.id}`}
                  className="block truncate font-[560] text-body hover:underline"
                >
                  {p.name}
                </Link>
                {(p.role || p.open_tasks > 0) && (
                  <p className="num text-ink-3">
                    {p.role && nameOf(p.role)}
                    {p.role && p.open_tasks > 0 && " · "}
                    {p.open_tasks > 0 && (
                      <Link
                        to={tasksAt(p.id, { assignee: member.user.id, open: "1" })}
                        className="hover:text-ink hover:underline"
                      >
                        {plural(p.open_tasks, "open task")}
                      </Link>
                    )}
                  </p>
                )}
              </div>
              {may && (
                <IconButton
                  icon={X}
                  label={`Take out of ${p.name}`}
                  onClick={() => void takeOut(p, member.user, p)}
                />
              )}
            </li>
          );
        })}
      </ul>
    </Part>
  );
}

function Changes({ userId }: { userId: string }) {
  const org = useOrg();
  const names = useNames();
  const { data } = api.useQuery("get", "/orgs/{org_id}/audit", {
    params: { path: { org_id: org.id }, query: { actor_id: userId, limit: 5 } },
  });
  if (!data?.items.length) return null;
  return (
    <Part
      title="Recent changes"
      action={
        <Link
          to={`/settings/audit?person=${userId}`}
          className="text-accent-ink text-small hover:underline"
        >
          Show all
        </Link>
      }
    >
      <ul className="divide-y divide-line">
        {data.items.map((event) => (
          <li key={event.id} className="flex gap-3 py-2.5 text-small">
            <span className="min-w-0 flex-1 first-letter:uppercase">
              <EventText event={event} names={names} />
            </span>
            <span className="shrink-0 text-ink-3">
              <Ago value={event.created_at} />
            </span>
          </li>
        ))}
      </ul>
    </Part>
  );
}
