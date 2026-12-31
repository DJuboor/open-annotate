import { useState } from "react";
import { useNavigate } from "react-router";
import { api, http, refresh } from "@/api/client";
import { compact, count, plural } from "@/lib/format";
import { useMe, useOrg } from "@/shell/me";
import {
  Button,
  CopyButton,
  confirm,
  Field,
  Input,
  Logo,
  Panel,
  Setting,
  toast,
  toastError,
} from "@/ui";
import { Danger, SavedMark, SettingsPage, useSavedText } from "./parts";

export default function General() {
  const org = useOrg();
  // Another organization starts with its own name in the field.
  return <OfOrganization key={org.id} />;
}

function OfOrganization() {
  const org = useOrg();
  const me = useMe();
  const path = { org_id: org.id };
  const stats = api.useQuery("get", "/orgs/{org_id}/stats", { params: { path } });
  const status = api.useQuery("get", "/auth/status", {});
  const name = useSavedText(org.name, async (text) => {
    await http.PATCH("/orgs/{org_id}", { params: { path }, body: { name: text } });
    await refresh("/me");
  });
  const s = stats.data;
  return (
    <SettingsPage
      title="General"
      state={
        s ? (
          <>
            {org.name} has {plural(s.members, "member")}, {plural(s.projects, "project")} and{" "}
            {compact(s.annotations)} labels on {plural(s.items, "item")}.
          </>
        ) : (
          "\u00a0"
        )
      }
    >
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-x-14 gap-y-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
        <div className="space-y-10">
          <Field
            label="Name of the organization"
            hint="People see it at the top left, in invitations and when they sign in."
            error={name.error}
          >
            <Input size="lg" maxLength={200} autoComplete="off" {...name.field} />
          </Field>
          <Panel>
            <Setting title="Organization ID" description={<Breaking>{org.id}</Breaking>}>
              <CopyButton text={org.id} />
            </Setting>
            <Setting
              title="Version"
              description={
                <>
                  Of this installation of OpenAnnotate.{" "}
                  <a
                    href="/licenses.txt"
                    target="_blank"
                    rel="noreferrer"
                    className="text-accent-ink hover:underline"
                  >
                    What it is made of
                  </a>
                </>
              }
            >
              <span className="num text-body">{status.data?.version}</span>
            </Setting>
            <Setting
              title="Email"
              description={
                status.data?.mail === false
                  ? "No mail server is set up. Send people their invitation links yourself."
                  : "Invitations and links for new passwords go out by email."
              }
            >
              {status.data && <span className="text-body">{status.data.mail ? "On" : "Off"}</span>}
            </Setting>
          </Panel>
        </div>
        <Invited organization={name.text.trim() || org.name} by={me.name} saved={name.state} />
      </div>
      <DeleteOrganization />
    </SettingsPage>
  );
}

const Breaking = ({ children }: { children: string }) => (
  <span className="[overflow-wrap:anywhere]">{children}</span>
);

/** The page behind an invitation, where most people read the name for the first time. */
function Invited({
  organization,
  by,
  saved,
}: {
  organization: string;
  by: string;
  saved: "saving" | "saved" | null;
}) {
  return (
    <figure>
      <div aria-hidden className="rounded-lg bg-surface px-7 pt-6 pb-8 shadow-card">
        <p className="flex items-center gap-2 font-[620] text-small">
          <Logo className="size-5" /> OpenAnnotate
        </p>
        <p className="mt-12 line-clamp-3 font-[640] text-title [overflow-wrap:anywhere]">
          Join {organization}
        </p>
        <p className="mt-2 text-body text-ink-2">{by} invited you to join as annotator.</p>
        <p className="mt-6 flex h-11 items-center justify-center rounded-md bg-ink font-[580] text-canvas text-small">
          Sign in and join
        </p>
      </div>
      <figcaption className="mt-3 flex min-h-5 items-center justify-between gap-4 text-ink-3 text-small">
        What invited people see
        <SavedMark state={saved} />
      </figcaption>
    </figure>
  );
}

function DeleteOrganization() {
  const org = useOrg();
  const go = useNavigate();
  const [busy, setBusy] = useState(false);
  const path = { org_id: org.id };

  async function remove() {
    setBusy(true);
    try {
      const { data: stats } = await http.GET("/orgs/{org_id}/stats", { params: { path } });
      if (!stats) return;
      const yes = await confirm({
        title: `Delete ${org.name}?`,
        body: `This deletes ${plural(stats.projects, "project")} with ${plural(stats.annotations, "label")}, ${plural(stats.items, "item")} with uploaded files, and all exports, roles and connections. ${stats.members === 1 ? "You lose" : `All ${count(stats.members)} members lose`} access at once. Files in your own buckets stay. Nobody can bring any of it back.`,
        action: "Delete organization",
        danger: true,
        typed: org.name,
      });
      if (!yes) return;
      await http.DELETE("/orgs/{org_id}", { params: { path, query: { confirm: org.name } } });
      await refresh("/me");
      go("/");
      toast(`${org.name} is deleted`);
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Danger
      title="Delete this organization"
      action={
        <Button onClick={remove} loading={busy} className="text-bad">
          Delete…
        </Button>
      }
    >
      Everything in it goes with it: projects, labels, datasets and members' access. Export what you
      need first.
    </Danger>
  );
}
