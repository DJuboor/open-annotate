import { Check, Copy, Minus, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { api, refresh } from "@/api/client";
import { useAddress } from "@/lib/address";
import { plural } from "@/lib/format";
import { useOrg } from "@/shell/me";
import {
  Button,
  ButtonLink,
  confirm,
  LoadError,
  Person,
  Segmented,
  Sheet,
  Skeleton,
  toastError,
  Waiting,
} from "@/ui";
import { Faces } from "../projects/parts";
import { Row, Rows, SettingsPage } from "./parts";
import { aboutRole, holdersOf, RIGHTS, type Role, useRoles } from "./rights";
import { Compare } from "./roles/Compare";
import { RoleEditor } from "./roles/RoleEditor";

/** What each role is for and who has it. One opens beside the list, and all can be compared. */
export default function Roles() {
  const { roles, data, error, refetch, canGive } = useRoles();
  const { one, set, openPanel, closePanel } = useAddress();
  const [editing, setEditing] = useState<{ role?: Role; from?: Role } | null>(null);
  const people = useMembers();
  const open = roles.find((r) => r.key === one("role"));
  const compares = one("view") === "compare";
  const own = roles.filter((r) => !r.built_in).length;

  return (
    <SettingsPage
      title="Roles"
      state={
        data &&
        `${own ? `${plural(own, "role")} of your own beside the seven built-in ones.` : "The seven built-in roles."} A role counts everywhere, and in a single project somebody can have another.`
      }
      actions={
        <>
          <Segmented
            aria-label="Show"
            value={compares ? "compare" : "list"}
            onChange={(view) => set({ view: view === "compare" ? view : null, role: null })}
            options={[
              { value: "list", label: "List" },
              { value: "compare", label: "Compare" },
            ]}
          />
          <Button variant="primary" icon={Plus} onClick={() => setEditing({})}>
            New role
          </Button>
        </>
      }
    >
      {error && !data ? (
        <LoadError error={error} retry={refetch} />
      ) : !data ? (
        <Waiting>
          <div className="space-y-7 pt-3">
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="space-y-2">
                <Skeleton className="w-28" />
                <Skeleton className="w-3/5" />
              </div>
            ))}
          </div>
        </Waiting>
      ) : compares ? (
        <Compare roles={roles} onOpen={(role) => openPanel({ role: role.key })} />
      ) : (
        <Rows label="Roles">
          {roles.map((role) => (
            <Row
              key={role.key}
              onOpen={() => openPanel({ role: role.key })}
              title={role.name}
              note={aboutRole(role)}
              aside={
                <span className="flex items-center gap-3 text-ink-3">
                  {role.key_count > 0 && plural(role.key_count, "API key")}
                  {role.member_count > 0 && (
                    <Faces people={people(role.key)} total={role.member_count} />
                  )}
                  {!holdersOf(role) && "Nobody has it"}
                </span>
              }
            />
          ))}
        </Rows>
      )}
      {open && !editing && (
        <OneRole
          role={open}
          people={people(open.key)}
          mayChange={canGive(open.key)}
          onEdit={() => setEditing({ role: open })}
          onCopy={() => setEditing({ from: open })}
          onClose={() => closePanel({ role: null })}
        />
      )}
      {editing && <RoleEditor {...editing} onClose={() => setEditing(null)} />}
    </SettingsPage>
  );
}

/** The people with a role, by its key. */
function useMembers() {
  const org = useOrg();
  const { data = [] } = api.useQuery("get", "/orgs/{org_id}/members", {
    params: { path: { org_id: org.id } },
  });
  const people = data.filter((m) => !m.is_service);
  return (role: string) => people.filter((m) => m.role === role).map((m) => m.user);
}

function OneRole({
  role,
  people,
  mayChange,
  onEdit,
  onCopy,
  onClose,
}: {
  role: Role;
  people: { id: string; name: string; email?: string }[];
  mayChange: boolean;
  onEdit: () => void;
  onCopy: () => void;
  onClose: () => void;
}) {
  const remove = api.useMutation("delete", "/roles/{role_id}", {
    onSuccess: () => {
      onClose();
      return refresh("/orgs/{org_id}/roles");
    },
    onError: toastError,
  });
  async function askToDelete() {
    const yes = await confirm({
      title: `Delete the role ${role.name}?`,
      body: "This works only while nobody has it, no invitation offers it and no project uses it.",
      action: "Delete role",
      danger: true,
    });
    if (yes) remove.mutate({ params: { path: { role_id: role.id! } } });
  }
  const parts = [true, false].map((may) => ({
    may,
    groups: RIGHTS.map(({ group, rights }) => ({
      group,
      rights: rights.filter((r) => role.permissions.includes(r.id) === may),
    })).filter((g) => g.rights.length),
  }));
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()} title={role.name}>
      <p className="text-pretty text-ink-2 text-reading">{aboutRole(role)}.</p>
      <div className="mt-5 flex flex-wrap gap-2">
        {!role.built_in && (
          <Button icon={Pencil} variant="primary" disabled={!mayChange} onClick={onEdit}>
            Change
          </Button>
        )}
        <Button icon={Copy} onClick={onCopy}>
          Make a copy
        </Button>
      </div>
      {parts.map(
        ({ may, groups }) =>
          groups.length > 0 && (
            <section key={String(may)} className="mt-9">
              <h3 className="font-[620] text-heading">{may ? "May" : "May not"}</h3>
              {groups.map(({ group, rights }) => (
                <div key={group} className="mt-4">
                  <h4 className="text-ink-3 text-small">{group}</h4>
                  <ul className="mt-1.5 space-y-2.5">
                    {rights.map((right) => (
                      <li key={right.id} className="flex gap-3 text-body">
                        {may ? (
                          <Check className="mt-0.75 size-4 shrink-0 text-good" aria-hidden />
                        ) : (
                          <Minus className="mt-0.75 size-4 shrink-0 text-ink-4" aria-hidden />
                        )}
                        <span className={may ? undefined : "text-ink-2"}>
                          {right.name}
                          {may && right.hint && (
                            <span className="block text-ink-3 text-small">{right.hint}</span>
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>
          ),
      )}
      <section className="mt-9">
        <h3 className="font-[620] text-heading">{holdersOf(role) || "Nobody has it yet"}</h3>
        <ul className="mt-3 space-y-2.5">
          {people.slice(0, 8).map((user) => (
            <li key={user.id} className="flex">
              <Person user={user} />
            </li>
          ))}
        </ul>
        <div className="mt-5 flex flex-wrap gap-2 empty:hidden">
          {role.member_count > 0 && (
            <ButtonLink to={`/members?role=${role.key}`}>
              {role.member_count > 8 ? `All ${role.member_count} members` : "Open in Members"}
            </ButtonLink>
          )}
          {role.key_count > 0 && <ButtonLink to="/settings/api-keys">Open API keys</ButtonLink>}
        </div>
      </section>
      {!role.built_in && (
        <div className="mt-10 border-t pt-5">
          <Button
            icon={Trash2}
            className="text-bad"
            disabled={!mayChange || !!holdersOf(role)}
            onClick={askToDelete}
          >
            Delete role…
          </Button>
          {holdersOf(role) && (
            <p className="mt-2 text-ink-3 text-small">
              {[
                role.member_count > 0 && "Give the people who have it another role first.",
                role.key_count > 0 && "Revoke the API keys that have it first.",
              ]
                .filter(Boolean)
                .join(" ")}
            </p>
          )}
        </div>
      )}
    </Sheet>
  );
}
