import { useMemo } from "react";
import { api } from "@/api/client";
import { useOrg } from "@/shell/me";
import { type AuditEvent, type Names, sentence } from "./happened";
import { useRoles } from "./rights";

/** Turns the keys, addresses and ids in the audit log into names. */
export function useNames(): Names {
  const org = useOrg();
  const { nameOf } = useRoles();
  const { data } = api.useQuery("get", "/orgs/{org_id}/members", {
    params: { path: { org_id: org.id } },
  });
  const [byEmail, byId] = useMemo(
    () => [
      new Map(data?.map((m) => [m.user.email, m.user.name])),
      new Map(data?.map((m) => [m.user.id, m.user.name])),
    ],
    [data],
  );
  return {
    role: nameOf,
    person: (email) => byEmail.get(email) ?? email,
    personById: (id) => byId.get(id) ?? "somebody who left",
  };
}

/** What happened, with the names of people and things stronger than the rest. */
export function EventText({ event, names }: { event: AuditEvent; names: Names }) {
  return sentence(event, names).map((part, i) =>
    typeof part === "string" ? (
      part
    ) : (
      <strong key={i} className="font-[600]">
        {part.name}
      </strong>
    ),
  );
}

/** The same as plain text. */
export const saidOf = (event: AuditEvent, names: Names): string =>
  sentence(event, names)
    .map((part) => (typeof part === "string" ? part : part.name))
    .join("");

/** Whether the server has forgotten who it was, see forgetting.py. Then the address is gone too. */
export const isForgotten = (event: AuditEvent): boolean => event.actor.startsWith("Former member ");

/** Who did it: a person, or a program with its API key. */
export const actorName = (event: AuditEvent): string =>
  // The log keeps an email address for people and the name of the key for programs.
  event.actor.includes("@") ? (event.actor_name ?? event.actor) : event.actor;
