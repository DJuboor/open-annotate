import { api } from "@/api/client";
import { useOrg } from "@/shell/me";
import { Field, MultiCombobox } from "@/ui";
import { RoleSelect, useRoles } from "../rights";

/** What a key may do: its role, and its projects where the role does not open all of them. */
export function KeyRights({
  role,
  setRole,
  projectIds,
  setProjectIds,
}: {
  role: string;
  setRole: (role: string) => void;
  projectIds: string[];
  setProjectIds: (ids: string[]) => void;
}) {
  const org = useOrg();
  const { data: projects = [] } = api.useQuery("get", "/orgs/{org_id}/projects", {
    params: { path: { org_id: org.id } },
  });
  return (
    <>
      <Field label="Role" hint="What the program may do.">
        <RoleSelect value={role} onChange={setRole} />
      </Field>
      {!useOpensAll(role) && (
        <Field
          label="Projects"
          hint={
            projectIds.length
              ? "It sees nothing else."
              : "This role opens only projects it was added to. Without one, it sees none."
          }
        >
          <MultiCombobox
            aria-label="Projects"
            placeholder="None yet"
            value={projectIds}
            onChange={setProjectIds}
            options={projects.map((p) => ({ value: p.id, text: p.name }))}
          />
        </Field>
      )}
    </>
  );
}

export function useOpensAll(role: string): boolean {
  const { roles } = useRoles();
  return roles.find((r) => r.key === role)?.permissions.includes("projects.all") ?? true;
}
