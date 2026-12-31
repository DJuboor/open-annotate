import { KeyRound, LogIn, Plus } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { api, refresh, type Schemas } from "@/api/client";
import { plural } from "@/lib/format";
import { useCan, useMe, useOrg } from "@/shell/me";
import {
  Badge,
  Button,
  ButtonLink,
  confirm,
  Dialog,
  Field,
  LoadError,
  Notice,
  Panel,
  Section,
  Segmented,
  Setting,
  Skeleton,
  Switch,
  Waiting,
} from "@/ui";
import { Faces } from "../projects/parts";
import { Choices, Row, Rows, SettingsPage } from "./parts";
import { useRoles } from "./rights";
import { signInState } from "./sections";
import { isComplete, PROTOCOLS, type Protocol, VENDORS, type Vendor } from "./sign-in/vendors";

/** How people get in: a password, the providers of the organization, and the rules for both. */
export default function SignInSettings() {
  const org = useOrg();
  const isOwner = useCan("org.manage");
  const { nameOf } = useRoles();
  const [adding, setAdding] = useState(false);
  const params = { path: { org_id: org.id } };
  const { data, error, refetch } = api.useQuery("get", "/orgs/{org_id}/sso", { params });
  const { data: policy } = api.useQuery("get", "/orgs/{org_id}/sign-in-policy", { params });
  const required = !!policy?.sso_required;
  const state = data && signInState(data, policy);

  return (
    <SettingsPage
      title="Sign-in"
      state={
        state &&
        (data.some((c) => c.enabled)
          ? required
            ? `People sign in with ${state.short}. A password opens the organization only for its owners.`
            : `People sign in with ${state.short}, or with a password${policy?.two_step_required ? " and a code from their phone" : ""}.`
          : policy?.two_step_required
            ? "People sign in with their email address, a password and a code from their phone."
            : "People sign in with their email address and a password.")
      }
      actions={
        isOwner && (
          <Button variant="primary" icon={Plus} onClick={() => setAdding(true)}>
            Set up single sign-on
          </Button>
        )
      }
    >
      {error && !data ? (
        <LoadError error={error} retry={refetch} />
      ) : !data ? (
        <Waiting>
          <div className="space-y-8 pt-3">
            <Skeleton className="w-2/5" />
            <Skeleton className="w-3/5" />
          </div>
        </Waiting>
      ) : (
        <>
          {!isOwner && (
            <Notice className="mb-5">
              Only owners change this, because whoever sets up a provider decides who gets in.
            </Notice>
          )}
          <Rows label="Ways to sign in">
            <Row
              picture={<KeyRound className="size-5 shrink-0 text-ink-3" aria-hidden />}
              title="Password"
              note={
                policy?.two_step_required
                  ? "At least 10 characters, and a code from the phone."
                  : "At least 10 characters. Everybody can add a code from their phone in their account."
              }
              aside={
                <Badge tone={required ? "neutral" : "good"}>
                  {required ? "Only owners" : "On"}
                </Badge>
              }
            />
            {data.map((c) => (
              <Row
                key={c.id}
                to={isOwner ? `/settings/sign-in/${c.id}` : undefined}
                picture={<LogIn className="size-5 shrink-0 text-ink-3" aria-hidden />}
                title={c.name}
                note={`${PROTOCOLS[c.config.protocol ?? "oidc"]}, for ${c.domains.join(", ") || "every email address"}. ${c.default_role ? `New people become ${nameOf(c.default_role)}` : "Only people who were invited can join"}.`}
                aside={
                  c.enabled ? (
                    <Badge tone={c.tested_at ? "good" : "warn"}>
                      {c.tested_at ? "On" : "On, not tested"}
                    </Badge>
                  ) : (
                    <Badge>{isComplete(c) ? "Off" : "Not finished"}</Badge>
                  )
                }
              />
            ))}
          </Rows>
          {!data.length && (
            <p className="mt-5 max-w-[66ch] text-pretty text-ink-2 text-small">
              With single sign-on, people use the account they have at your company: Okta, Microsoft
              Entra ID, Google Workspace, Keycloak or any provider with OpenID Connect or SAML. You
              test it before anybody depends on it.
            </p>
          )}
          <Section title="Rules">
            {policy && (
              <div className="space-y-4">
                {data.length > 0 && <RequireSso isOn={required} providers={data} />}
                <RequireTwoStep policy={policy} />
              </div>
            )}
          </Section>
        </>
      )}
      {adding && (
        <NewProvider taken={(data ?? []).map((c) => c.name)} onClose={() => setAdding(false)} />
      )}
    </SettingsPage>
  );
}

function useChange() {
  const org = useOrg();
  const { mutate, error } = api.useMutation("patch", "/orgs/{org_id}/sign-in-policy", {
    onSuccess: () => refresh("/orgs/{org_id}/sign-in-policy", "/me"),
  });
  return {
    error,
    change: (body: Schemas["SignInPolicyPatch"]) =>
      mutate({ params: { path: { org_id: org.id } }, body }),
  };
}

function RequireSso({ isOn, providers }: { isOn: boolean; providers: Schemas["SsoOut"][] }) {
  const isOwner = useCan("org.manage");
  const { change, error } = useChange();
  const on = providers.filter((c) => c.enabled);
  // Nobody has got through with its settings, so requiring it could lock everybody out.
  const untested = !isOn && !on.some((c) => c.tested_at) ? on[0] : undefined;

  async function set(on: boolean) {
    const yes =
      !on ||
      (await confirm({
        title: "Require single sign-on for everybody?",
        body: "From now on a password does not open this organization. Everybody who signed in with one, except owners, has to sign in again through the provider. API keys keep working.",
        action: "Require it",
      }));
    if (yes) change({ sso_required: on });
  }

  return (
    <Panel>
      <Setting
        title="Require single sign-on"
        description={
          untested
            ? `Test ${untested.name} first: nobody has got through with its present settings yet. If they are wrong, only owners with a password could get in.`
            : !isOn && !on.length
              ? "Turn on a provider first. A password then no longer opens this organization, except for its owners."
              : "A password then no longer opens this organization. Owners can still use theirs, so that somebody gets in when the provider fails: at least one owner needs a password."
        }
      >
        {untested && isOwner ? (
          <ButtonLink to={`/settings/sign-in/${untested.id}`}>Test {untested.name}</ButtonLink>
        ) : (
          <Switch
            aria-label="Require single sign-on"
            checked={isOn}
            disabled={!isOwner || (!isOn && !on.length)}
            onChange={set}
          />
        )}
      </Setting>
      {error && (
        <Notice tone="bad" className="mx-5 mb-4">
          {error.message}
        </Notice>
      )}
    </Panel>
  );
}

function RequireTwoStep({ policy }: { policy: Schemas["SignInPolicy"] }) {
  const org = useOrg();
  const me = useMe();
  const isOwner = useCan("org.manage");
  const { change, error } = useChange();
  const members = api.useQuery("get", "/orgs/{org_id}/members", {
    params: { path: { org_id: org.id } },
  });
  // Only people who manage members are told who has it. While single sign-on is required, a
  // password opens the organization only for owners, so the others need no second step here.
  const without =
    members.data
      ?.filter((m) => !m.is_service && m.mfa_enabled === false)
      .filter((m) => !policy.sso_required || m.role === "owner")
      .map((m) => m.user) ?? [];
  const { two_step_required: isOn, without_two_step: n } = policy;
  const needsOwn = !isOn && isOwner && !me.mfa_enabled && !me.account_locked;

  async function set(on: boolean) {
    const yes =
      !on ||
      (await confirm({
        title: "Require two-step sign-in?",
        body: n
          ? `${plural(n, "member does", "members do")} not have it yet. This organization is closed for them from now on, until they have set it up on the page that they then see. API keys keep working.`
          : "Everybody has it already. From now on this organization is closed for whoever turns it off.",
        action: "Require it",
      }));
    if (yes) change({ two_step_required: on });
  }

  return (
    <Panel>
      <Setting
        title="Require two-step sign-in"
        description={
          needsOwn
            ? "Turn it on for your own account first, or you could not get in any more."
            : "A password then opens this organization only together with a code from the phone. Identity providers ask for a second step themselves."
        }
      >
        {needsOwn ? (
          <ButtonLink to="/account">Your account</ButtonLink>
        ) : (
          <Switch
            aria-label="Require two-step sign-in"
            checked={isOn}
            disabled={!isOwner}
            onChange={set}
          />
        )}
      </Setting>
      {n > 0 && (
        <p className="num flex flex-wrap items-center gap-x-3 gap-y-2 px-5 pb-4 text-ink-2 text-small">
          {isOn
            ? `Waiting for ${plural(n, "member")} to set it up`
            : `${plural(n, "member does", "members do")} not have it yet`}
          {without.length > 0 && (
            <Link to="/members" className="rounded-full">
              <Faces people={without} />
            </Link>
          )}
        </p>
      )}
      {error && (
        <Notice tone="bad" className="mx-5 mb-4">
          {error.message}
        </Notice>
      )}
    </Panel>
  );
}

const ABOUT: Record<Protocol, string> = {
  oidc: "The simpler one: three values to copy. Choose it unless your company wants SAML.",
  saml: "For companies that use SAML everywhere, and for providers without OpenID Connect.",
};

/** Creates a provider that is off, because it needs our addresses before it gives out its own. */
function NewProvider({ taken, onClose }: { taken: string[]; onClose: () => void }) {
  const org = useOrg();
  const go = useNavigate();
  const [vendor, setVendor] = useState<Vendor>("okta");
  const [protocol, setProtocol] = useState<Protocol>("oidc");
  const create = api.useMutation("post", "/orgs/{org_id}/sso", {
    onSuccess: (made) => {
      void refresh("/orgs/{org_id}/sso");
      go(`/settings/sign-in/${made.id}?at=${vendor}`);
    },
  });
  // The name is on the button people sign in with, so two providers need two names.
  let name = vendor === "other" ? "Company account" : VENDORS[vendor];
  if (taken.includes(name)) name = `${name} ${taken.length + 1}`;
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Where do people have their accounts?"
      description="The next page says step by step what to enter where. Nothing changes for anybody until you turn it on."
      onSubmit={() =>
        create.mutate({
          params: { path: { org_id: org.id } },
          body: {
            name,
            config: { protocol },
            domains: [],
            default_role: "annotator",
            enabled: false,
          },
        })
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={create.isPending}>
            Continue
          </Button>
        </>
      }
    >
      <div className="space-y-6">
        <Choices
          label="Where people have their accounts"
          value={vendor}
          onChange={setVendor}
          options={Object.entries(VENDORS).map(([value, title]) => ({
            value: value as Vendor,
            title,
          }))}
        />
        <Field label="Protocol" hint={ABOUT[protocol]}>
          <Segmented
            aria-label="Protocol"
            value={protocol}
            onChange={setProtocol}
            options={Object.entries(PROTOCOLS).map(([value, label]) => ({
              value: value as Protocol,
              label,
            }))}
          />
        </Field>
        {create.error && <Notice tone="bad">{create.error.message}</Notice>}
      </div>
    </Dialog>
  );
}
