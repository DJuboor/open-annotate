import { useState } from "react";
import { ApiError, api, type Permission, refresh } from "@/api/client";
import { useOrg } from "@/shell/me";
import { Button, Checkbox, Combobox, confirm, Field, Input, Notice, Sheet } from "@/ui";
import { holdersOf, RIGHTS, type Role, useRoles } from "../rights";

/** Makes a role, or changes one for everybody who has it. */
export function RoleEditor({
  role,
  from,
  onClose,
}: {
  role?: Role;
  /** The role that a new one starts from. */
  from?: Role;
  onClose: () => void;
}) {
  const org = useOrg();
  const { roles } = useRoles();
  const [name, setName] = useState(role?.name ?? "");
  const [rights, setRights] = useState(() => new Set(role?.permissions ?? from?.permissions));
  const [start, setStart] = useState(from?.key ?? null);
  const [touched, setTouched] = useState(false);
  const options = {
    onSuccess: async () => {
      await refresh("/orgs/{org_id}/roles", "/me");
      onClose();
    },
  };
  const create = api.useMutation("post", "/orgs/{org_id}/roles", options);
  const change = api.useMutation("put", "/roles/{role_id}", options);
  const { error, isPending } = role ? change : create;
  const gives = roles
    .filter((r) => r.key !== role?.key && r.permissions.every((p) => rights.has(p)))
    .map((r) => r.name);
  const about = (right: { id: Permission; hint?: string }) => {
    if (!org.permissions.includes(right.id)) {
      return "You cannot give this, because you do not have it";
    }
    if (right.id !== "members.manage" || !rights.has(right.id)) return right.hint;
    return `${gives.length ? `Only with these roles: ${gives.join(", ")}` : "With no role yet"}. For more, tick everything that the other role allows`;
  };
  const taken = error instanceof ApiError && error.code === "role_exists";

  function toggle(id: Permission, on: boolean) {
    setTouched(true);
    setRights((before) => {
      const next = new Set(before);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function save() {
    // Everybody has "member", and rights that this version does not know stay as they are.
    const body = { name: name.trim(), permissions: [...rights] };
    if (role) change.mutate({ params: { path: { role_id: role.id! } }, body });
    else create.mutate({ params: { path: { org_id: org.id } }, body });
  }

  async function close() {
    const yes =
      !touched ||
      (await confirm({ title: "Close without saving?", action: "Close", danger: true }));
    if (yes) onClose();
  }

  return (
    <Sheet
      open
      onOpenChange={(open) => !open && void close()}
      title={role ? `Change ${role.name}` : "New role"}
    >
      <form
        className="space-y-6"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <Field label="Name" error={taken ? error.message : null}>
          <Input
            autoFocus
            value={name}
            placeholder="Vendor lead"
            maxLength={200}
            onChange={(e) => {
              setTouched(true);
              setName(e.target.value);
            }}
          />
        </Field>
        {!role && (
          <Field label="Start from" optional hint="Ticks what that role allows. Change it below.">
            <Combobox
              value={start}
              placeholder="Nothing"
              options={roles.map((r) => ({ value: r.key, text: r.name }))}
              onChange={(key) => {
                setStart(key);
                const permissions = roles.find((r) => r.key === key)?.permissions ?? [];
                setRights(new Set(permissions.filter((p) => org.permissions.includes(p))));
              }}
            />
          </Field>
        )}
        {RIGHTS.map(({ group, rights: list }) => (
          <fieldset key={group} className="space-y-2.5">
            <legend className="mb-2.5 font-semibold text-body">{group}</legend>
            {list.map((right) => {
              return (
                <Checkbox
                  key={right.id}
                  checked={rights.has(right.id)}
                  disabled={!org.permissions.includes(right.id)}
                  hint={about(right)}
                  onChange={(on) => toggle(right.id, on)}
                >
                  {right.name}
                </Checkbox>
              );
            })}
          </fieldset>
        ))}
        {role && <Differences role={role} rights={rights} />}
        {error && !taken && <Notice tone="bad">{error.message}</Notice>}
        <div className="-mx-5 -mb-6 sticky -bottom-6 z-2 flex items-center gap-3 border-t bg-raised px-5 py-3">
          <p className="min-w-0 flex-1 text-ink-3 text-small">
            {role && holdersOf(role) && `Applies at once to ${holdersOf(role)}`}
          </p>
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!name.trim()} loading={isPending}>
            {role ? "Save" : "Create role"}
          </Button>
        </div>
      </form>
    </Sheet>
  );
}

/** What a change gives and takes away, before it is saved. */
function Differences({ role, rights }: { role: Role; rights: Set<Permission> }) {
  const all = RIGHTS.flatMap((g) => g.rights);
  const parts = [
    {
      title: "Is added",
      list: all.filter((r) => rights.has(r.id) && !role.permissions.includes(r.id)),
    },
    {
      title: "Is taken away",
      list: all.filter((r) => !rights.has(r.id) && role.permissions.includes(r.id)),
    },
  ].filter((p) => p.list.length);
  if (!parts.length) return null;
  const takesWork = (["task.annotate", "task.review", "projects.all"] as const).some(
    (p) => !rights.has(p) && role.permissions.includes(p),
  );
  return (
    <Notice title={`What changes${holdersOf(role) && ` for ${holdersOf(role)}`}`}>
      {parts.map(({ title, list }) => (
        <p key={title}>
          {title}: {list.map((r) => r.name).join("; ")}
        </p>
      ))}
      {takesWork && <p>Open tasks they can no longer do go back to everybody.</p>}
    </Notice>
  );
}
