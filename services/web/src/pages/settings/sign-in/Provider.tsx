import { CircleCheck } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { ApiError, api, refresh, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { useLeaving } from "@/lib/leave";
import { useCan, useOrg } from "@/shell/me";
import {
  Button,
  CopyField,
  confirm,
  Empty,
  Field,
  Input,
  LoadError,
  Notice,
  SaveBar,
  Select,
  Skeleton,
  Switch,
  toast,
  toastError,
  Waiting,
} from "@/ui";
import { WhereItLeads } from "../../members/Invite";
import { Danger, Guide, SettingsPage, Steps } from "../parts";
import { RoleSelect, useRoles } from "../rights";
import { ProviderFields, type Values, valuesOf } from "./ProviderFields";
import {
  isComplete,
  issuerFrom,
  PROTOCOLS,
  register,
  VENDORS,
  type Vendor,
  vendorOf,
} from "./vendors";

type Connection = Schemas["SsoOut"];

/** Setting up one identity provider, from registering there to turning it on here. */
export default function SignInProvider() {
  const { connectionId } = useParams();
  const org = useOrg();
  const isOwner = useCan("org.manage");
  const { data, error, refetch } = api.useQuery("get", "/orgs/{org_id}/sso", {
    params: { path: { org_id: org.id } },
  });
  const connection = data?.find((c) => c.id === connectionId);
  const back = { to: "/settings/sign-in", label: "Sign-in" };
  if (connection && isOwner) return <Setup key={connection.id} connection={connection} />;
  return (
    <SettingsPage title="Sign-in provider" back={back}>
      {!isOwner ? (
        <Empty title="Only owners set up single sign-on">
          Whoever sets up a provider decides who gets in. Ask an owner of the organization.
        </Empty>
      ) : data || error ? (
        <LoadError
          error={data ? new ApiError(404, "not_found", "Not found") : error}
          retry={refetch}
        />
      ) : (
        <Waiting>
          <Skeleton className="h-96 max-w-3xl" />
        </Waiting>
      )}
    </SettingsPage>
  );
}

/** The whole settings, as the server wants them; a secret that is left out stays as it is. */
const bodyOf = (c: Connection, v: Values): Schemas["SsoIn"] => ({
  name: v.name.trim() || c.name,
  config:
    c.config.protocol === "saml"
      ? {
          protocol: "saml",
          entity_id: v.entityId.trim(),
          sso_url: v.ssoUrl.trim() || null,
          certificate: v.certificate.trim(),
        }
      : {
          protocol: "oidc",
          issuer: issuerFrom(v.issuer) || null,
          client_id: v.clientId.trim(),
          client_secret: v.secret.trim() || null,
        },
  domains: v.domains.split(/[\s,;]+/).filter(Boolean),
  default_role: v.role || null,
  enabled: c.enabled,
});

function Setup({ connection: c }: { connection: Connection }) {
  const { one, set: setAddress } = useAddress();
  const protocol = PROTOCOLS[c.config.protocol ?? "oidc"];
  const vendor = (one("at") as Vendor | null) ?? vendorOf(c);
  const [values, setValues] = useState(() => valuesOf(c, vendor));
  const [changed, setChanged] = useState(false);
  const [testing, setTesting] = useState(false);
  useLeaving(changed ? "What you entered here is not saved." : null);
  const update = api.useMutation("put", "/sso/{sso_connection_id}", {
    onSuccess: (saved) => {
      setValues(valuesOf(saved, vendor));
      setChanged(false);
      return refresh("/orgs/{org_id}/sso");
    },
  });
  const begin = api.useMutation("post", "/sso/{sso_connection_id}/test");
  const path = { params: { path: { sso_connection_id: c.id } } };
  const set = (part: Partial<Values>) => {
    setChanged(true);
    setValues((v) => ({ ...v, ...part }));
  };
  const problem = update.error instanceof ApiError ? update.error : null;
  const save = () => update.mutateAsync({ ...path, body: bodyOf(c, values) });

  async function test() {
    setTesting(true);
    try {
      if (changed) await save();
      const { url } = await begin.mutateAsync(path);
      window.location.assign(url);
    } catch (error) {
      setTesting(false);
      if (error instanceof ApiError && error.code === "incomplete") toastError(error);
    }
  }

  const isReady = isComplete(c);
  const { domains } = c;
  return (
    <SettingsPage
      title={c.name}
      back={{ to: "/settings/sign-in", label: "Sign-in" }}
      state={
        c.enabled && !c.tested_at
          ? "On, but nobody has got through with its present settings yet. Test it, so that you know it works."
          : c.enabled
            ? `On. ${domains.length ? `People with an address of ${domains.join(", ")}` : "Everybody the provider knows"} can sign in with it, over ${protocol}.`
            : isReady
              ? "Off. Test it, then turn it on. Until then nothing changes for anybody."
              : "Not finished. Register OpenAnnotate at the provider, then bring back what it shows you. Until you turn it on, nothing changes for anybody."
      }
    >
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-x-14 gap-y-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,21rem)]">
        <form
          className="min-w-0"
          onSubmit={(e) => {
            e.preventDefault();
            void save().catch(() => {});
          }}
        >
          <Stage
            number={1}
            title={`Register OpenAnnotate at ${vendor === "other" ? "the provider" : VENDORS[vendor]}`}
          >
            <WhereItLeads link={c.callback_url} title="These addresses lead to this computer only">
              Then register the new ones.
            </WhereItLeads>
            <Guide title="What to do there" open={!isReady}>
              <Field label="Show instructions for" className="max-w-60">
                <Select
                  size="sm"
                  value={vendor}
                  onChange={(at) => setAddress({ at })}
                  options={Object.entries(VENDORS).map(([value, label]) => ({
                    value: value as Vendor,
                    label,
                  }))}
                />
              </Field>
              <Steps>
                {register(vendor, c).map((step, i) => (
                  <li key={i}>{step}</li>
                ))}
              </Steps>
            </Guide>
          </Stage>
          <Stage number={2} title="Bring back what the provider shows you">
            <ProviderFields
              connection={c}
              vendor={vendor}
              values={values}
              set={set}
              problem={problem}
            />
          </Stage>
          <Stage number={3} title="Decide who gets in">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label="Email domains"
                optional={vendor !== "google"}
                className="sm:col-span-2"
                error={
                  problem?.field("domains") ??
                  (problem?.code === "domains_required" ? problem.message : null)
                }
                hint="People who enter an address of these on the sign-in page are offered this provider first. Addresses of other domains are refused. Empty lets in everybody the provider knows, by the direct link."
              >
                <Input
                  value={values.domains}
                  placeholder="acme.com, acme.co.uk"
                  spellCheck={false}
                  onChange={(e) => set({ domains: e.target.value })}
                />
              </Field>
              <Field
                label="Role for new people"
                hint="For those who were not invited. An invitation decides for the others."
              >
                <RoleSelect
                  value={values.role}
                  not={["owner"]}
                  none={["Nobody new", "Only people who were invited can join"]}
                  onChange={(role) => set({ role })}
                />
              </Field>
              <Field label="Name" hint="What people here call it, such as Acme account.">
                <Input
                  value={values.name}
                  required
                  maxLength={200}
                  onChange={(e) => set({ name: e.target.value })}
                />
              </Field>
            </div>
            {c.domains_taken.length > 0 && (
              <Notice
                tone="warn"
                title={`${c.domains_taken.join(", ")} already leads somewhere else`}
              >
                Another organization on this server listed it first, so its people are sent there.
                Give yours the direct link instead.
              </Notice>
            )}
          </Stage>
          {problem && !isAtField(problem) && (
            <Notice tone="bad" className="mt-6">
              {problem.message}
            </Notice>
          )}
          <SaveBar
            show={changed}
            saving={update.isPending && !testing}
            onDiscard={() => {
              update.reset();
              setValues(valuesOf(c, vendor));
              setChanged(false);
            }}
          />
        </form>
        <aside
          className={cn(
            "space-y-7 lg:sticky lg:top-8",
            (isReady || changed) && "max-lg:order-first",
          )}
        >
          {one("result") && <Result connection={c} result={one("result")!} />}
          <section>
            <h2 className="font-[620] text-heading">Test it</h2>
            <p className="mt-1 text-pretty text-ink-2 text-small">
              You sign in at the provider once and come back here. The test lets nobody in. Once it
              worked, single sign-on can be required. If you do not come back but see an error
              there, compare the address in step 1 with what you entered at the provider.
            </p>
            <Button
              className="mt-3"
              variant={(c.enabled && c.tested_at) || one("result") ? "secondary" : "primary"}
              onClick={test}
              loading={testing}
              disabled={!changed && !isReady}
            >
              {changed ? "Save and test" : "Test"}
            </Button>
          </section>
          <section className="space-y-4">
            <h2 className="font-[620] text-heading">Turn it on</h2>
            <TurnOn connection={c} unsaved={changed} />
            {c.enabled && (
              <Field
                label="Direct link"
                hint="Signs in with this provider right away. Use it as a bookmark, or in your intranet."
              >
                <CopyField value={c.start_url} label="Copy link" />
              </Field>
            )}
          </section>
        </aside>
      </div>
      <Remove connection={c} />
    </SettingsPage>
  );
}

const isAtField = (p: ApiError): boolean =>
  p.code === "domains_required" ||
  p.code === "bad_issuer" ||
  p.code === "bad_certificate" ||
  p.code === "secret_needed" ||
  p.fields.length > 0;

function Stage({
  number,
  title,
  children,
}: {
  number: number;
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="mt-12 grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-2 first:mt-0">
      <span className="num font-[620] text-heading text-ink-3">{number}</span>
      <div className="space-y-4">
        <h2 className="font-[620] text-heading">{title}</h2>
        {children}
      </div>
    </section>
  );
}

/** Why a provider cannot be turned off or removed now: the only way in would close. */
function useLastWayIn(c: Connection): string | null {
  const params = { params: { path: { org_id: useOrg().id } } };
  const { data: policy } = api.useQuery("get", "/orgs/{org_id}/sign-in-policy", params);
  const { data: all = [] } = api.useQuery("get", "/orgs/{org_id}/sso", params);
  if (!policy?.sso_required || !c.enabled) return null;
  if (all.some((other) => other.enabled && other.tested_at && other.id !== c.id)) return null;
  return "Single sign-on is required, and no other provider is on and tested. Stop requiring it first, on the page Sign-in.";
}

/** Turns a provider on, or off once somebody has read what that means. */
function useTurn(c: Connection) {
  const update = api.useMutation("put", "/sso/{sso_connection_id}", {
    onSuccess: () => refresh("/orgs/{org_id}/sso"),
    onError: toastError,
  });
  async function set(enabled: boolean) {
    const yes =
      enabled ||
      (await confirm({
        title: `Turn off ${c.name}?`,
        body: "Everybody who signed in through it is signed out at once and needs a password to come back. Who has none gets one with “Forgot your password?”. The settings stay.",
        action: "Turn off",
        danger: true,
      }));
    if (!yes) return;
    const body = { ...bodyOf(c, valuesOf(c, "other")), enabled };
    update.mutate({ params: { path: { sso_connection_id: c.id } }, body });
  }
  return { set, isPending: update.isPending };
}

function TurnOn({ connection: c, unsaved }: { connection: Connection; unsaved: boolean }) {
  const { set, isPending } = useTurn(c);
  const lastWayIn = useLastWayIn(c);
  const isReady = isComplete(c) && !unsaved;
  return (
    <div className="flex items-start gap-3">
      <Switch
        aria-label={`Let people sign in with ${c.name}`}
        checked={c.enabled}
        disabled={isPending || !!lastWayIn || (!c.enabled && !isReady)}
        onChange={set}
      />
      <div className="text-body">
        Let people sign in with {c.name}
        <p className="text-ink-3 text-small">
          {c.enabled
            ? (lastWayIn ?? "Passwords work as well, unless you require single sign-on.")
            : isReady
              ? "Passwords keep working next to it."
              : unsaved
                ? "Save your changes first."
                : "Fill in what the provider shows you first."}
        </p>
      </div>
    </div>
  );
}

const ADVICE: Record<Schemas["Refusal"], [happened: string, todo: string, todoWithSaml?: string]> =
  {
    unavailable: ["This provider no longer exists here", "Open it again from the list."],
    unreachable: [
      "The provider did not answer",
      "Check its address in step 2, and that this server can reach it.",
    ],
    misconfigured: [
      "The provider does not accept OpenAnnotate, or sends too little",
      "Compare the client ID and enter the secret again.",
      "Set the format of the name ID to persistent and turn encryption off.",
    ],
    denied: [
      "The provider refused, or you cancelled there",
      "Check that you are among the people who may use the app at the provider.",
    ],
    expired: ["It took too long, or this answer was used before", "Start the test again."],
    invalid: [
      "The answer of the provider failed a security check",
      "Compare the addresses in step 1 and the certificate or issuer in step 2 letter by letter. The line below says which check it was.",
    ],
    email_missing: [
      "The provider sent no email address",
      "Allow the scope email for this client.",
      "Have it send one as an attribute named email.",
    ],
    email_unverified: [
      "The provider has not verified your email address",
      "Verify it there, or have an administrator mark it as verified.",
    ],
    email_not_allowed: [
      "Your email address is outside the domains in step 3",
      "Add its domain, or test with another account.",
    ],
    not_invited: [
      "You were not invited, and only invited people may join",
      "Choose a role for new people in step 3, or test with another account.",
    ],
    account_disabled: ["Your account is disabled on this server", "Test with another account."],
    account_conflict: [
      "This email address already belongs to another account at the provider",
      "If it is the same person, remove the member and have them sign in again.",
    ],
    too_many_attempts: ["Too many attempts in a short time", "Wait a minute and test again."],
  };

/** What came of the test that somebody just returned from. */
function Result({ connection, result }: { connection: Connection; result: string }) {
  const { nameOf } = useRoles();
  const turn = useTurn(connection);
  const { data, error } = api.useQuery("get", "/sso/{sso_connection_id}/test", {
    params: { path: { sso_connection_id: connection.id }, query: { result } },
  });
  if (error) {
    return <Notice>The result of the last test is gone. Test again to see it.</Notice>;
  }
  if (!data) return null;
  const [happened, first, withSaml = first] = ADVICE[data.problem ?? "invalid"];
  const todo = connection.config.protocol === "saml" ? withSaml : first;
  if (!data.worked) {
    return (
      <Notice tone="bad" title={happened}>
        {todo}
        {data.detail && <p className="mt-2 text-caption text-ink-2">{data.detail}</p>}
      </Notice>
    );
  }
  return (
    <section role="status" className="rounded-md bg-good-soft px-4 py-3.5 text-small">
      <h2 className="flex items-center gap-2 font-[580] text-body">
        <CircleCheck className="size-4 shrink-0 text-good" aria-hidden />
        The test worked
      </h2>
      <p className="mt-1 [overflow-wrap:anywhere]">
        {connection.name} says that you are {data.name} ({data.email}).{" "}
        {data.is_new
          ? `With this address you would join as ${nameOf(data.role ?? "")}.`
          : `That is a member already, with the role ${nameOf(data.role ?? "")}.`}
      </p>
      {!connection.enabled && (
        <Button
          variant="primary"
          className="mt-3"
          loading={turn.isPending}
          onClick={() => turn.set(true)}
        >
          Turn it on
        </Button>
      )}
    </section>
  );
}

function Remove({ connection: c }: { connection: Connection }) {
  const go = useNavigate();
  const lastWayIn = useLastWayIn(c);
  const remove = api.useMutation("delete", "/sso/{sso_connection_id}", {
    onSuccess: async () => {
      go("/settings/sign-in");
      toast(`${c.name} is removed`);
      await refresh("/orgs/{org_id}/sso");
    },
    onError: toastError,
  });
  return (
    <Danger
      title="Remove this provider"
      action={
        <Button
          className="text-bad"
          loading={remove.isPending}
          disabled={!!lastWayIn}
          onClick={async () => {
            const yes = await confirm({
              title: `Remove ${c.name}?`,
              body: "Everybody who signed in through it is signed out at once. Their accounts stay, but they need a password to come back, and get one with “Forgot your password?”. To use this provider again, you would start from the beginning.",
              action: "Remove provider",
              danger: true,
              typed: c.enabled ? c.name : undefined,
            });
            if (yes) remove.mutate({ params: { path: { sso_connection_id: c.id } } });
          }}
        >
          Remove provider…
        </Button>
      }
    >
      {lastWayIn ??
        "Everybody who signed in through it is signed out and needs a password to come back. Their accounts and labels stay."}
    </Danger>
  );
}
