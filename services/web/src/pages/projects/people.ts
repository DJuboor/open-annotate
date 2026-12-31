/** Who can do what in a project, from roles in the organization and in the project. */
import { useMemo } from "react";
import { api, type Permission, type Schemas } from "@/api/client";
import { useCan, useOrg } from "@/shell/me";

type User = Schemas["UserRef"];

export interface Worker {
  user: User;
  /** The role that counts here. */
  role: string;
  roleName: string;
  team?: string | null;
  can: (permission: Permission) => boolean;
  /** Their role in the organization opens every project, so a role in one has no effect. */
  everywhere: boolean;
  /** Their entry in the project, when they were added to it. */
  member?: Schemas["ProjectMemberOut"];
  /** They have not accepted their invitation yet, so there is only their address. */
  invited?: boolean;
}

/** Everybody in the organization with the role they would have in a project. */
export function usePeople(projectId?: string): {
  people: Worker[];
  roles: Schemas["RoleOut"][];
  error: unknown;
  isPending: boolean;
} {
  const org = useOrg();
  const path = { params: { path: { org_id: org.id } } };
  const members = api.useQuery("get", "/orgs/{org_id}/members", path);
  const roles = api.useQuery("get", "/orgs/{org_id}/roles", path);
  const added = api.useQuery(
    "get",
    "/projects/{project_id}/members",
    { params: { path: { project_id: projectId ?? "" } } },
    { enabled: !!projectId },
  );
  const people = useMemo(() => {
    const known = new Map(roles.data?.map((r) => [r.key, r]));
    const inProject = new Map(added.data?.map((m) => [m.user.id, m]));
    return (members.data ?? []).map((m): Worker => {
      const member = inProject.get(m.user.id);
      const everywhere = !!known.get(m.role)?.permissions.includes("projects.all");
      const role = everywhere ? m.role : (member?.role ?? m.role);
      const permissions = known.get(role)?.permissions ?? [];
      return {
        user: m.user,
        role,
        roleName: known.get(role)?.name ?? role,
        team: m.team,
        can: (p) => permissions.includes(p),
        everywhere,
        member,
      };
    });
  }, [members.data, roles.data, added.data]);
  return {
    people,
    roles: roles.data ?? [],
    error: members.error ?? roles.error ?? added.error,
    isPending: members.isPending || roles.isPending || (!!projectId && added.isPending),
  };
}

/** Everybody who can be in a new project: the members, and who was invited to become one. */
export function useCandidates(): ReturnType<typeof usePeople> {
  const org = useOrg();
  const everybody = usePeople();
  const { data } = api.useQuery(
    "get",
    "/orgs/{org_id}/invitations",
    { params: { path: { org_id: org.id } } },
    { enabled: useCan("members.manage") },
  );
  const invited = (data ?? []).map(({ id, email, role, team }): Worker => {
    const { name = role, permissions = [] } = everybody.roles.find((r) => r.key === role) ?? {};
    return {
      user: { id, name: email, email },
      role,
      roleName: name,
      team,
      can: (p) => permissions.includes(p),
      everywhere: permissions.includes("projects.all"),
      invited: true,
    };
  });
  return { ...everybody, people: [...everybody.people, ...invited] };
}

/** What a new project is sent about the people with these addresses. */
export const taking = (people: Worker[], chosen: string[]) => {
  const them = people.filter((p) => chosen.includes(p.user.email));
  return {
    members: them.filter((p) => !p.invited).map((p) => ({ user_id: p.user.id })),
    invited: them.filter((p) => p.invited).map((p) => p.user.email),
  };
};

/** What typing looks through to find somebody. */
export const wordsOf = ({ user, team }: Worker): string =>
  `${user.name} ${user.email} ${team ?? ""}`;

/** Those who can work in the project: added to it, or in every project by their role. */
export const inProject = (p: Worker): boolean => p.everywhere || !!p.member;
