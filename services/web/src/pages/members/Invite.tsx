import { useState } from "react";
import { api, refresh, type Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";
import { ProjectChoice } from "@/pages/projects/parts";
import { useCan, useOrg } from "@/shell/me";
import {
  Badge,
  Button,
  CopyButton,
  CopyField,
  confirm,
  Dialog,
  Field,
  Notice,
  OptionList,
  Textarea,
} from "@/ui";
import { aboutRole, RoleSelect, useRoles } from "../settings/rights";
import { addressesIn } from "./addresses";
import { TeamField, teamsOf } from "./teams";

type Invitation = Schemas["InvitationOut"];
/** In one request. */
export const MOST = 200;
const SHOWN = 6;

/** Invites as many people as somebody pastes, then shows the links when no email goes out. */
export function Invite({
  members,
  onInvited,
  onClose,
}: {
  members: Schemas["MemberOut"][];
  /** For a project that is being made and takes them, so there is none to choose. */
  onInvited?: (emails: string[]) => void;
  onClose: () => void;
}) {
  const org = useOrg();
  const { roles, canGive } = useRoles();
  const mayAddToProjects = useCan("project.manage");
  const [text, setText] = useState("");
  const [chosen, setRole] = useState("annotator");
  // Somebody who may not give that one starts with the least of what they may give.
  const key = canGive(chosen) ? chosen : (roles.findLast((r) => canGive(r.key))?.key ?? chosen);
  const role = roles.find((r) => r.key === key);
  const [team, setTeam] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[] | null>(null);
  const list = api.useQuery("get", "/orgs/{org_id}/projects", {
    params: { path: { org_id: org.id } },
  });
  const waiting = api.useQuery("get", "/orgs/{org_id}/invitations", {
    params: { path: { org_id: org.id } },
  });
  const invite = api.useMutation("post", "/orgs/{org_id}/invitations", {
    onSuccess: (made) => {
      onInvited?.(made.map((i) => i.email));
      return refresh("/orgs/{org_id}/invitations");
    },
  });
  const { data: status } = api.useQuery("get", "/auth/status");
  if (invite.data) return <Links invited={invite.data} onClose={onClose} />;

  const { found, unclear } = addressesIn(text);
  const here = new Map(members.map((m) => [m.user.email.toLowerCase(), m.user.name]));
  const already = found.filter((a) => here.has(a));
  // Their link goes on working. One that has expired is made again.
  const invited = new Set(
    waiting.data?.filter((i) => new Date(i.expires_at) > new Date()).map((i) => i.email),
  );
  const waitingFor = found.filter((a) => invited.has(a) && !here.has(a));
  const fresh = found.filter((a) => !here.has(a) && !invited.has(a));
  const opensAll = role?.permissions.includes("projects.all");
  const running = list.data?.filter((p) => !p.archived_at) ?? [];
  const asksProjects = !onInvited && mayAddToProjects && running.length > 0;
  // Where there is only one, that is where they are needed.
  const projects = picked ?? (asksProjects && running.length === 1 ? [running[0]!.id] : []);

  async function close() {
    const lost = text.trim() && !invite.isPending;
    if (!lost || (await confirm({ title: "Close without inviting anybody?", action: "Close" }))) {
      onClose();
    }
  }

  return (
    <Dialog
      open
      size={asksProjects ? "lg" : "md"}
      onOpenChange={(open) => !open && void close()}
      title="Invite people"
      onSubmit={() => {
        if (!fresh.length || fresh.length > MOST) return;
        invite.mutate({
          params: { path: { org_id: org.id } },
          body: { emails: fresh, role: key, project_ids: opensAll ? [] : projects, team },
        });
      }}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button
            type="submit"
            variant="primary"
            disabled={!fresh.length || fresh.length > MOST}
            loading={invite.isPending}
          >
            {fresh.length ? `Invite ${plural(fresh.length, "person", "people")}` : "Invite"}
          </Button>
        </>
      }
    >
      {status && (
        <WhereItLeads link={status.public_url} title="Their links would open on this computer only">
          Then invite people.
        </WhereItLeads>
      )}
      <div className={asksProjects ? "grid gap-x-8 gap-y-5 md:grid-cols-2" : undefined}>
        <div className="space-y-5">
          <Field
            label="Email addresses"
            hint={
              !text
                ? "Paste as many as you like, from a spreadsheet or an email."
                : found.length + unclear.length
                  ? undefined
                  : "There is no email address in this yet."
            }
            error={fresh.length > MOST ? `Invite at most ${MOST} people at once` : null}
          >
            <Textarea
              autoFocus
              rows={4}
              className="max-h-48"
              value={text}
              placeholder={"ada@example.com\ngrace@example.com"}
              onChange={(e) => setText(e.target.value)}
            />
          </Field>
          {found.length + unclear.length > 0 && (
            <div className="-mt-2 space-y-2 text-ink-2 text-small" aria-live="polite">
              {fresh.length > 0 && (
                <p className="flex flex-wrap gap-1.5">
                  {fresh.slice(0, SHOWN).map((a) => (
                    <Badge key={a} tone="accent" className="max-w-full">
                      <span className="truncate">{a}</span>
                    </Badge>
                  ))}
                  {fresh.length > SHOWN && <Badge>{count(fresh.length - SHOWN)} more</Badge>}
                </p>
              )}
              {already.length > 0 && (
                <p>Here already, so left out: {already.map((a) => here.get(a)).join(", ")}</p>
              )}
              {waitingFor.length > 0 && (
                <p className="[overflow-wrap:anywhere]">
                  Invited already, so left out: {waitingFor.join(", ")}. New links for them are
                  under <b className="font-[560]">Invited</b>.
                </p>
              )}
              {unclear.length > 0 && (
                <p className="text-warn [overflow-wrap:anywhere]">
                  Not an email address, so left out: {unclear.join(", ")}
                </p>
              )}
            </div>
          )}
          <Field label="Role" hint={role && aboutRole(role)}>
            <RoleSelect value={key} onChange={setRole} />
          </Field>
          <Field label="Team">
            <TeamField
              value={team}
              teams={teamsOf([...members, ...(waiting.data ?? [])])}
              onChange={setTeam}
            />
          </Field>
          {invite.error && <Notice tone="bad">{invite.error.message}</Notice>}
        </div>
        {asksProjects && (
          <div className="flex min-w-0 flex-col gap-1.5">
            <h3 className="font-[560] text-small">
              Projects <span className="ml-1 font-normal text-ink-3">optional</span>
            </h3>
            {opensAll ? (
              <p className="text-ink-2 text-small">The role {role?.name} opens every project.</p>
            ) : (
              <OptionList
                autoFocus={false}
                stays
                className="h-80 rounded-md border max-md:h-64"
                placeholder="Search projects"
                chosen={new Set(projects)}
                onPick={(id) =>
                  setPicked(
                    projects.includes(id) ? projects.filter((p) => p !== id) : [...projects, id],
                  )
                }
                options={running.map((p) => ({
                  value: p.id,
                  text: p.name,
                  label: <ProjectChoice project={p} />,
                }))}
              />
            )}
            {!opensAll && !projects.length && (
              <p className="text-pretty text-ink-3 text-small">
                Without a project they find no work here, until somebody adds them to one.
              </p>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** Warns when a link leads to this computer only, or somewhere else than whoever sends it is. */
export function WhereItLeads({
  link,
  title = "Opens on this computer only",
  children = "Then make a new link.",
}: {
  link: string;
  title?: string;
  /** What to do after that. */
  children?: string;
}) {
  const { host, hostname } = new URL(link);
  if (!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(hostname)) {
    if (host === location.host) return null;
    return (
      <Notice
        tone="warn"
        className="mb-5"
        title={`Links lead to ${host}, and you are at ${location.host}`}
      >
        If {host} is not right, correct <code className="font-mono">OA_PUBLIC_URL</code> and start
        OpenAnnotate again. {children}
      </Notice>
    );
  }
  return (
    <Notice tone="warn" className="mb-5" title={title}>
      To let others in, set <code className="font-mono">OA_PUBLIC_URL</code> to an address that they
      reach, such as https://annotate.example.com, and start OpenAnnotate again. {children}
    </Notice>
  );
}

/** What happened to the invitations: on their way by email, or links for somebody to send. */
export function Links({ invited, onClose }: { invited: Invitation[]; onClose: () => void }) {
  const emailed = invited.every((i) => i.emailed);
  const one = invited.length === 1;
  const people = plural(invited.length, "invitation");
  const [copied, setCopied] = useState<ReadonlySet<string>>(new Set());
  const copy = (some: Invitation[]) =>
    setCopied((before) => new Set([...before, ...some.map((i) => i.id)]));
  return (
    <Dialog
      open
      size="md"
      stays={!emailed && copied.size < invited.length}
      onOpenChange={(open) => !open && onClose()}
      title={emailed ? `${people} sent` : `Send ${one ? "this link" : "these links"} yourself`}
      description={
        emailed
          ? "Each person gets an email with a link that works for 7 days."
          : `This server does not send email. ${one ? "The link works" : "Each link works"} for 7 days and only for its address. You cannot see ${one ? "it" : "them"} again later, but make a new one.`
      }
      footer={
        <>
          {!one && (
            <CopyButton
              size="md"
              text={invited.map((i) => `${i.email}\t${i.link}`).join("\n")}
              label="Copy all with addresses"
              onCopied={() => copy(invited)}
            />
          )}
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        </>
      }
    >
      {!emailed && <WhereItLeads link={invited[0]!.link!} />}
      <ul className="space-y-4">
        {invited.map((i) => (
          <li key={i.id}>
            <p className="mb-1.5 truncate font-[560] text-small">{i.email}</p>
            <CopyField value={i.link!} label="Copy link" onCopied={() => copy([i])} />
          </li>
        ))}
      </ul>
    </Dialog>
  );
}

/** A link with which somebody chooses a new password, for whoever sends it to them. */
export function PasswordLink({
  name,
  link,
  onClose,
}: {
  name: string;
  link: string;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <Dialog
      open
      size="md"
      stays={!copied}
      onOpenChange={(open) => !open && onClose()}
      title={`Send this link to ${name}`}
      description="They choose a new password with it. It works once, for one hour, and whoever has it can use it. Two-step sign-in stays as it is."
      footer={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      <WhereItLeads link={link} />
      <CopyField value={link} label="Copy link" onCopied={() => setCopied(true)} />
    </Dialog>
  );
}
