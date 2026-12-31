/** Who was invited and has not joined yet, with a new link for those who lost theirs. */
import { MoreHorizontal } from "lucide-react";
import { useState } from "react";
import { api, refresh, type Schemas } from "@/api/client";
import { date } from "@/lib/format";
import { PHONE, useMedia } from "@/lib/media";
import { useOrg } from "@/shell/me";
import { Ago, Button, confirm, IconButton, Menu, Panel, toast, toastError } from "@/ui";
import { useRoles } from "../settings/rights";
import { Links, MOST } from "./Invite";

export type Invitation = Schemas["InvitationOut"];

export function Invitations({ waiting }: { waiting: Invitation[] }) {
  const org = useOrg();
  const { nameOf } = useRoles();
  const isPhone = useMedia(PHONE);
  const [renewed, setRenewed] = useState<Invitation[] | null>(null);
  const [isRenewing, setRenewing] = useState(false);
  const invite = api.useMutation("post", "/orgs/{org_id}/invitations", { onError: toastError });
  /** Makes new links, with one request for all who were invited to the same. */
  async function renew(these: Invitation[]) {
    const alike = new Map<string, Invitation[]>();
    these.forEach((i, n) => {
      const same = JSON.stringify([i.role, i.project_ids, i.team, Math.floor(n / MOST)]);
      alike.set(same, [...(alike.get(same) ?? []), i]);
    });
    setRenewing(true);
    const asked = [...alike.values()].map((some) => {
      const { role, project_ids, team } = some[0]!;
      return invite.mutateAsync({
        params: { path: { org_id: org.id } },
        body: { emails: some.map((i) => i.email), role, project_ids, team, replace: true },
      });
    });
    const made = await Promise.allSettled(asked);
    const links = made.flatMap((m) => (m.status === "fulfilled" ? m.value : []));
    setRenewing(false);
    if (links.length) setRenewed(links);
    await refresh("/orgs/{org_id}/invitations");
  }
  const renewAll = async () => {
    const title = `Make new links for all ${waiting.length}?`;
    const body = "The links that they have now stop working.";
    if (await confirm({ title, body, action: "Make new links" })) await renew(waiting);
  };
  const withdraw = api.useMutation("delete", "/orgs/invitations/{invitation_id}", {
    onSuccess: () => refresh("/orgs/{org_id}/invitations"),
    onError: toastError,
  });
  const actions = (i: Invitation) => [
    {
      label: "New link",
      onSelect: () => void renew([i]),
    },
    {
      label: "Withdraw",
      onSelect: () =>
        withdraw.mutate(
          { params: { path: { invitation_id: i.id } } },
          { onSuccess: () => toast(`The link for ${i.email} no longer works`) },
        ),
    },
  ];
  return (
    <>
      {waiting.length > 1 && (
        <div className="mb-2 flex justify-end">
          <Button size="sm" loading={isRenewing} onClick={() => void renewAll()}>
            New links for all
          </Button>
        </div>
      )}
      <Panel>
        {waiting.map((i) => (
          <div key={i.id} className="flex items-center gap-3.5 py-3 pr-3 pl-4">
            <span
              aria-hidden
              className="grid size-10 shrink-0 place-items-center rounded-full border-[1.5px] border-ink-4 border-dashed font-[620] text-ink-3 text-small uppercase"
            >
              {i.email[0]}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate font-[560] text-body">{i.email}</p>
              <p className="text-ink-3 text-small">
                {nameOf(i.role)}
                {i.team && ` · ${i.team}`} · invited <Ago value={i.created_at} /> ·{" "}
                {new Date(i.expires_at) < new Date() ? (
                  <span className="font-[560] text-warn">the link has expired</span>
                ) : (
                  <>link works until {date(i.expires_at)}</>
                )}
              </p>
              {i.mail_problem && (
                <p className="mt-0.5 text-pretty text-bad text-small [overflow-wrap:anywhere]">
                  The email did not arrive. {i.mail_problem}. You can send a new link yourself.
                </p>
              )}
            </div>
            {isPhone ? (
              <Menu
                trigger={<IconButton icon={MoreHorizontal} label={`Actions for ${i.email}`} />}
                items={actions(i)}
              />
            ) : (
              actions(i).map((a) => (
                <Button key={a.label} size="sm" variant="ghost" onClick={a.onSelect}>
                  {a.label}
                </Button>
              ))
            )}
          </div>
        ))}
      </Panel>
      {renewed && <Links invited={renewed} onClose={() => setRenewed(null)} />}
    </>
  );
}
