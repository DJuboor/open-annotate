/** Who works in a project and as what. */
import { UserMinus, UserPlus, Users } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { api, type Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";
import { useCan, useOrg } from "@/shell/me";
import { useProject } from "@/shell/project";
import {
  Avatar,
  Button,
  type Column,
  confirm,
  DataTable,
  Dialog,
  Empty,
  Field,
  IconButton,
  LoadError,
  OptionList,
  RowActions,
  SearchInput,
  Section,
  Select,
  search,
  toast,
  toastError,
} from "@/ui";
import { Invitations } from "../../members/Invitations";
import { aboutRole } from "../../settings/rights";
import { addToProject, membershipChanged, takeOut } from "../membership";
import { PersonChoice, tasksAt } from "../parts";
import { inProject, usePeople, type Worker, wordsOf } from "../people";
import { Names } from "./Names";

/** As in the organization: the role is not set for this project. */
const SAME = "same";
/** With more people than this somebody looks for a name. */
const MANY = 12;

export default function People() {
  const project = useProject();
  const org = useOrg();
  const { people, roles, error, isPending } = usePeople(project.id);
  const invitations = api.useQuery(
    "get",
    "/orgs/{org_id}/invitations",
    { params: { path: { org_id: org.id } } },
    { enabled: useCan("members.manage") },
  );
  const invited = (invitations.data ?? []).filter((i) => i.project_ids.includes(project.id));
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const put = api.useMutation("put", "/projects/{project_id}/members/{user_id}", {
    onSettled: membershipChanged,
    onError: toastError,
  });
  if (error) return <LoadError error={error} retry={() => void membershipChanged()} />;

  const here = people.filter(inProject);
  const members = here.filter((p) => !p.everywhere);
  const everywhere = here.filter((p) => p.everywhere);
  const found = search(
    members.map((p) => ({ ...p, text: wordsOf(p) })),
    query,
  );
  const nameOf = (key: string) => roles.find((r) => r.key === key)?.name ?? key;
  // A role that opens every project cannot be given in one.
  const usable = roles.filter((r) => !r.permissions.includes("projects.all"));
  const at = (p: Worker) => ({ path: { project_id: project.id, user_id: p.user.id } });

  const setRole = async (p: Worker, role: string) => {
    const next = role === SAME ? null : role;
    const can = roles.find((r) => r.key === (next ?? p.member?.org_role))?.permissions ?? [];
    const open = p.member?.open_tasks ?? 0;
    const loses =
      (p.can("task.annotate") && !can.includes("task.annotate")) ||
      (p.can("task.review") && !can.includes("task.review"));
    if (open && loses) {
      const yes = await confirm({
        title: `Make ${p.user.name} ${nameOf(next ?? p.member?.org_role ?? "").toLowerCase()}?`,
        body: `They have ${plural(open, "task")} open. Those they can no longer do go back to everybody.`,
        action: "Change role",
      });
      if (!yes) return;
    }
    put.mutate({ params: at(p), body: { role: next } });
  };
  const columns: Column<Worker>[] = [
    {
      id: "person",
      header: "Person",
      width: "minmax(9rem,2fr)",
      cell: (p) => (
        <span className="flex min-w-0 items-center gap-3.5">
          <Avatar name={p.user.name} size="lg" />
          <span className="min-w-0">
            <span className="block truncate font-[580] text-body">{p.user.name}</span>
            <span className="block truncate font-normal text-ink-3 text-small">{p.user.email}</span>
          </span>
        </span>
      ),
    },
    {
      id: "role",
      header: "Role here",
      width: "13rem",
      phone: "bare",
      cell: (p) => (
        <Select
          size="sm"
          className="relative z-1 w-full"
          aria-label={`Role of ${p.user.name}`}
          value={p.member?.role ?? SAME}
          onChange={(role) => void setRole(p, role)}
          options={[
            { value: SAME, label: `${nameOf(p.member?.org_role ?? "")}, as everywhere` },
            ...usable.map((r) => ({ value: r.key, label: r.name })),
          ]}
        />
      ),
    },
    {
      id: "open",
      header: "Open tasks",
      width: "7.5rem",
      align: "right",
      phone: "hidden",
      cell: (p) =>
        p.member?.open_tasks ? (
          <Link
            className="relative z-1 underline-offset-3 hover:underline"
            to={tasksAt(project.id, { assignee: p.user.id, open: "1" })}
          >
            {count(p.member.open_tasks)}
          </Link>
        ) : (
          <span className="text-ink-3">None</span>
        ),
    },
    {
      id: "remove",
      header: "",
      width: "2.5rem",
      align: "right",
      phone: "aside",
      cell: (p) => (
        <RowActions>
          <IconButton
            icon={UserMinus}
            label={`Remove ${p.user.name}`}
            onClick={() => p.member && void takeOut(project, p.user, p.member)}
          />
        </RowActions>
      ),
    },
  ];
  const others = people.filter((p) => !inProject(p));
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-3">
        <p className="min-w-0 flex-1 text-body text-ink-2">
          {isPending || others.length > 0 ? (
            "People you add see the project and get tasks from it."
          ) : (
            <>
              Everybody in the organization is in this project.{" "}
              <Link to="/members" className="text-accent-ink underline-offset-3 hover:underline">
                Invite more people
              </Link>
            </>
          )}
        </p>
        {members.length > MANY && (
          <SearchInput
            size="md"
            value={query}
            onChange={setQuery}
            placeholder="Search people"
            className="w-56 max-sm:order-1 max-sm:w-full"
          />
        )}
        {others.length > 0 && (
          <Button variant="primary" icon={UserPlus} onClick={() => setAdding(true)}>
            Add people
          </Button>
        )}
      </div>
      {(isPending || members.length > 0 || (others.length > 0 && !invited.length)) && (
        <DataTable
          label="People in this project"
          rows={found}
          rowKey={(p) => p.user.id}
          columns={columns}
          rowHeight={64}
          loading={isPending}
          empty={
            query ? (
              <Empty icon={Users} title={`Nobody matches “${query}”`} />
            ) : (
              <Empty icon={Users} title="Nobody was added yet">
                Only the people below see this project.
              </Empty>
            )
          }
        />
      )}
      {invited.length > 0 && (
        <Section
          title="Invited"
          description="They are in this project as soon as they open their link."
        >
          <Invitations waiting={invited} />
        </Section>
      )}
      <Names />
      {everywhere.length > 0 && (
        <Section
          title="In every project"
          description="Their role in the organization opens every project. It can be changed under Members."
        >
          <ul className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
            {everywhere.map((p) => (
              <li key={p.user.id} className="flex min-w-0 items-center gap-3.5">
                <Avatar name={p.user.name} size="lg" />
                <span className="min-w-0">
                  <span className="block truncate font-[580] text-body">{p.user.name}</span>
                  <span className="block text-ink-3 text-small">{p.roleName}</span>
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {adding && (
        <Add
          people={others}
          roles={usable}
          projectId={project.id}
          onClose={() => setAdding(false)}
        />
      )}
    </>
  );
}

function Add({
  people,
  roles,
  projectId,
  onClose,
}: {
  people: Worker[];
  roles: Schemas["RoleOut"][];
  projectId: string;
  onClose: () => void;
}) {
  const [chosen, setChosen] = useState<string[]>([]);
  const [role, setRole] = useState(SAME);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const options = people.map((p) => ({
    value: p.user.id,
    text: wordsOf(p),
    label: <PersonChoice user={p.user} />,
    note: [p.team, p.roleName].filter(Boolean).join(" · "),
  }));
  // Without ticks, the button is for everybody whom the search has found.
  const found = query.trim() ? search(options, query).map((o) => o.value) : [];
  const isAll = !chosen.length && found.length > 1;
  const them = isAll ? found : chosen;
  const add = async () => {
    if (!them.length) return;
    setBusy(true);
    const added = await addToProject(projectId, them, role === SAME ? null : role);
    setBusy(false);
    if (!added) return;
    toast(`Added ${plural(them.length, "person", "people")}`);
    onClose();
  };
  return (
    <Dialog
      open
      size="md"
      onOpenChange={(open) => !open && onClose()}
      title="Add people"
      onSubmit={() => void add()}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!them.length}>
            {isAll
              ? `Add all ${count(them.length)}`
              : them.length
                ? `Add ${plural(them.length, "person", "people")}`
                : "Add"}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <OptionList
          stays
          className="h-80 rounded-md border"
          placeholder={people.some((p) => p.team) ? "Name, email or team" : "Name or email"}
          chosen={new Set(chosen)}
          onPick={(id) =>
            setChosen(chosen.includes(id) ? chosen.filter((c) => c !== id) : [...chosen, id])
          }
          options={options}
          onQuery={setQuery}
        />
        <Field
          label="Role here"
          hint="A role for this project counts only here. Elsewhere they keep the one they have."
        >
          <Select
            value={role}
            onChange={setRole}
            options={[
              { value: SAME, label: "The one they have everywhere" },
              ...roles.map((r) => ({ value: r.key, label: r.name, description: aboutRole(r) })),
            ]}
          />
        </Field>
      </div>
    </Dialog>
  );
}
