/** The sections of the settings, who may open them, and the state of each in a few words. */
import {
  Boxes,
  Building2,
  Cloud,
  KeyRound,
  LogIn,
  type LucideIcon,
  ScrollText,
  ShieldCheck,
  Webhook,
} from "lucide-react";
import { api, type Permission, type Schemas } from "@/api/client";
import { ago, listed, plural } from "@/lib/format";
import { useOrg } from "@/shell/me";
import { isEnding, isOver } from "./keys/life";
import { isBuiltIn, isStarting } from "./models/words";
import { arrived } from "./webhooks/words";

type SectionId =
  | "general"
  | "roles"
  | "sign-in"
  | "api-keys"
  | "storage"
  | "models"
  | "webhooks"
  | "audit";

interface Section {
  id: SectionId;
  name: string;
  icon: LucideIcon;
  needs: Permission;
}

const GROUPS: { name: string; sections: Section[] }[] = [
  {
    name: "Organization",
    sections: [{ id: "general", name: "General", icon: Building2, needs: "org.manage" }],
  },
  {
    name: "Access",
    sections: [
      { id: "roles", name: "Roles", icon: ShieldCheck, needs: "members.manage" },
      { id: "sign-in", name: "Sign-in", icon: LogIn, needs: "integrations.manage" },
      { id: "api-keys", name: "API keys", icon: KeyRound, needs: "keys.manage" },
    ],
  },
  {
    name: "Connections",
    sections: [
      { id: "storage", name: "Storage", icon: Cloud, needs: "integrations.manage" },
      { id: "models", name: "Models", icon: Boxes, needs: "integrations.manage" },
      { id: "webhooks", name: "Webhooks", icon: Webhook, needs: "integrations.manage" },
    ],
  },
  {
    name: "Record",
    sections: [{ id: "audit", name: "Audit log", icon: ScrollText, needs: "audit.read" }],
  },
];

/** The groups with what somebody may open. */
export const openTo = (permissions: Permission[]) =>
  GROUPS.map((g) => ({
    ...g,
    sections: g.sections.filter((s) => permissions.includes(s.needs)),
  })).filter((g) => g.sections.length);

export interface State {
  text: string;
  /** For the narrow list of a wide screen. */
  short: string;
  /** Something does not work, or stops working soon. */
  tone?: "warn" | "bad";
}

const counted = (n: number, one: string, many?: string): State => ({
  text: n ? plural(n, one, many) : "None yet",
  short: n ? String(n) : "",
});

export function signInState(
  providers: Pick<Schemas["SsoOut"], "name" | "enabled">[],
  policy?: Pick<Schemas["SignInPolicy"], "sso_required" | "two_step_required">,
): State {
  const on = providers.filter((p) => p.enabled).map((p) => p.name);
  const password = policy?.two_step_required ? "a password and a code" : "a password";
  if (!on.length) return { text: `With ${password}`, short: "Password" };
  const names = listed(on);
  return {
    text: policy?.sso_required ? `Only ${names}` : `${names}, or ${password}`,
    short: names,
  };
}

export function keysState(keys: Pick<Schemas["ApiKeyOut"], "expires_at">[]): State {
  const over = keys.filter(isOver).length;
  const ending = keys.filter(isEnding).length;
  const all = counted(keys.length, "key");
  if (over) return { ...all, text: `${all.text}, ${over} expired`, tone: "bad" };
  if (ending) {
    return {
      ...all,
      text: `${all.text}, ${ending} ${ending === 1 ? "expires" : "expire"} soon`,
      tone: "warn",
    };
  }
  return all;
}

type Model = Pick<
  Schemas["ModelOut"],
  "name" | "problem" | "included" | "downloading" | "capabilities"
>;

export function modelsState(models: Model[]): State {
  const broken = models.filter((m) => m.problem && !isStarting(m)).map((m) => m.name);
  const all = counted(models.length, "model");
  if (!broken.length) return all;
  const what = broken.length === 1 ? "does" : "do";
  return { ...all, text: `${listed(broken)} ${what} not answer`, tone: "bad" };
}

export function storageState(buckets: Pick<Schemas["StorageOut"], "name" | "problem">[]): State {
  const broken = buckets.filter((b) => b.problem).map((b) => b.name);
  const all = counted(buckets.length, "bucket");
  if (!broken.length) return all;
  return {
    ...all,
    text: `${listed(broken)} ${broken.length === 1 ? "does" : "do"} not work`,
    tone: "bad",
  };
}

export function webhooksState(
  hooks: Pick<Schemas["WebhookOut"], "enabled" | "last_delivery_at" | "last_status">[],
): State {
  const all = counted(hooks.length, "address", "addresses");
  const failing = hooks.filter((h) => h.enabled && h.last_delivery_at && !arrived(h)).length;
  if (!failing) return all;
  const which = failing === 1 ? "1 does not answer" : `${failing} do not answer`;
  return { ...all, text: `${all.text}, ${which}`, tone: "bad" };
}

/** The state of every section that is open to the person, as far as it is known. */
export function useStates(): Partial<Record<SectionId, State>> {
  const org = useOrg();
  const params = { path: { org_id: org.id } };
  const when = (needs: Permission) => ({
    enabled: org.permissions.includes(needs),
    staleTime: 30_000,
  });
  const connects = when("integrations.manage");
  const roles = api.useQuery("get", "/orgs/{org_id}/roles", { params }, when("members.manage"));
  const sso = api.useQuery("get", "/orgs/{org_id}/sso", { params }, connects);
  const policy = api.useQuery("get", "/orgs/{org_id}/sign-in-policy", { params }, connects);
  const keys = api.useQuery("get", "/orgs/{org_id}/api-keys", { params }, when("keys.manage"));
  const storage = api.useQuery("get", "/orgs/{org_id}/storage", { params }, connects);
  const models = api.useQuery("get", "/orgs/{org_id}/models", { params }, connects);
  const hooks = api.useQuery("get", "/orgs/{org_id}/webhooks", { params }, connects);
  const log = api.useQuery(
    "get",
    "/orgs/{org_id}/audit",
    { params: { ...params, query: { limit: 1 } } },
    when("audit.read"),
  );
  const own = roles.data?.filter((r) => !r.built_in).length;
  const last = log.data?.items[0];
  return {
    general: { text: org.name, short: "" },
    roles: roles.data && {
      text: own ? `The built-in ones and ${own} of your own` : "The built-in ones",
      short: String(roles.data.length),
    },
    "sign-in": sso.data && signInState(sso.data, policy.data),
    "api-keys": keys.data && keysState(keys.data),
    storage: storage.data && storageState(storage.data),
    models: models.data && modelsState(models.data.filter((m) => !isBuiltIn(m))),
    webhooks: hooks.data && webhooksState(hooks.data),
    audit: last && { text: `Last entry ${ago(last.created_at)}`, short: "" },
  };
}
