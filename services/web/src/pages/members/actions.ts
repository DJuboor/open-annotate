import { type ReactNode, useState } from "react";
import { useNavigate } from "react-router";
import { api, http, refresh, type Schemas } from "@/api/client";
import { count, listed, plural } from "@/lib/format";
import { useCan, useMe, useOrg } from "@/shell/me";
import { confirm, toast, toastError } from "@/ui";
import { whoGoesOn } from "../projects/GoOn";
import { isPersonal } from "../settings/keys/life";
import { useRoles } from "../settings/rights";
import { openWhereLess } from "./work";

type Member = Schemas["MemberListed"];
export type MemberActions = ReturnType<typeof useMemberActions>;

const listsChanged = () =>
  refresh("/orgs/{org_id}/members", "/orgs/{org_id}/roles", "/orgs/{org_id}/api-keys", "/me");
const changed = () => Promise.all([listsChanged(), refresh("/orgs/{org_id}/members/{user_id}")]);

/** Changing roles and removing people, one or many at once. */
export function useMemberActions() {
  const org = useOrg();
  const me = useMe();
  const go = useNavigate();
  const manages = useCan("members.manage");
  const managesKeys = useCan("keys.manage");
  const { canGive, nameOf, roles } = useRoles();
  const [passwordLink, setPasswordLink] = useState<{ name: string; link: string } | null>(null);
  const pathOf = (m: Pick<Member, "user">) => ({
    params: { path: { org_id: org.id, user_id: m.user.id } },
  });

  const withKeys = (
    m: Pick<Member, "user">,
    query: { revoke_keys: boolean; give_to?: string },
  ) => ({
    params: { ...pathOf(m).params, query },
  });

  const patch = api.useMutation("patch", "/orgs/{org_id}/members/{user_id}", {
    onSuccess: changed,
  });

  /** Does something for each person, and says for how many it failed and why. */
  async function each(members: Member[], run: (m: Member) => Promise<unknown>) {
    let failed = 0;
    let reason: unknown;
    for (const m of members) {
      await run(m).catch((error) => {
        failed++;
        reason = error;
      });
    }
    await changed();
    if (failed === 1) toastError(reason);
    else if (failed) {
      const why = reason instanceof Error ? reason.message : "";
      toast(`${plural(failed, "person", "people")} could not be changed. ${why}`, undefined, "bad");
    }
    return members.length - failed;
  }

  /** Asks before open tasks go back to everybody. Null means that none do. */
  async function mayTakeWork(members: Member[], role: string): Promise<boolean | null> {
    const details = await Promise.all(
      members.map((m) =>
        http.GET("/orgs/{org_id}/members/{user_id}", pathOf(m)).catch(() => ({ data: undefined })),
      ),
    );
    const open = details.reduce(
      (n, { data }) => n + (data ? openWhereLess(data, role, roles) : 0),
      0,
    );
    if (!open) return null;
    const [first, ...others] = members;
    const who = others.length ? plural(members.length, "person", "people") : first?.user.name;
    return confirm({
      title: `Give ${who} the role ${nameOf(role)}?`,
      body: `They have ${plural(open, "task")} open. Those they can no longer do go back to everybody.`,
      action: "Change role",
    });
  }

  /**
   * Asks before people go, and with which of the keys that they made for programs. Those work on
   * their own, so they do not end by themselves.
   */
  async function mayRemove(
    members: Pick<Member, "user">[],
    who: string,
    asked: { title: string; body: string; action: string; field?: ReactNode },
  ): Promise<{ revoke_keys: boolean } | null> {
    const ids = new Set(members.map((m) => m.user.id));
    const { data } = managesKeys
      ? await http
          .GET("/orgs/{org_id}/api-keys", { params: { path: { org_id: org.id } } })
          .catch(() => ({ data: undefined }))
      : { data: undefined };
    const keys = data?.filter((k) => ids.has(k.created_by?.id ?? "") && !isPersonal(k));
    const names = listed(keys?.map((k) => k.name) ?? []);
    const about = !keys
      ? ` API keys that ${who} made for programs go on working, until somebody who manages keys revokes them.`
      : keys.length
        ? keys.length === 1
          ? ` The key ${names} is for a program and would go on working.`
          : ` The keys ${names} are for programs and would go on working.`
        : "";
    let revoke_keys = false;
    const yes = await confirm({
      ...asked,
      body: asked.body + about,
      danger: true,
      also: keys?.length
        ? {
            label: `Also revoke the ${keys.length === 1 ? "key" : plural(keys.length, "key")} that ${who} made`,
            choose: (ticked) => {
              revoke_keys = ticked;
            },
          }
        : undefined,
    });
    return yes ? { revoke_keys } : null;
  }

  return {
    /** Whether the person may change or remove somebody: only those who may do no more than they. */
    canChange: (m: Member) => manages && canGive(m.role),

    async changeRole(m: Member, role: string) {
      const was = m.role;
      const asked = await mayTakeWork([m], role);
      if (asked === false) return;
      const put = (to: string, done: () => void) =>
        patch.mutate(
          { ...pathOf(m), body: { role: to } },
          { onSuccess: done, onError: toastError },
        );
      put(role, () =>
        toast(
          `${m.user.name} is now ${nameOf(role)}`,
          // The old role would not bring back the tasks that others can have by now.
          asked ? undefined : { label: "Undo", run: () => put(was, () => {}) },
        ),
      );
    },

    async changeRoles(members: Member[], role: string): Promise<boolean> {
      if ((await mayTakeWork(members, role)) === false) return false;
      const done = await each(members, (m) =>
        http.PATCH("/orgs/{org_id}/members/{user_id}", { ...pathOf(m), body: { role } }),
      );
      if (done) toast(`${plural(done, "person has", "people have")} the role ${nameOf(role)} now`);
      return true;
    },

    /** Puts people into a team or, without one, takes them out of theirs. */
    async setTeam(members: Member[], team: string | null): Promise<boolean> {
      const now = team ? `in ${team} now` : "in no team now";
      const put = async (ids: string[], to: string | null) => {
        const params = { path: { org_id: org.id } };
        await http.PATCH("/orgs/{org_id}/members", { params, body: { user_ids: ids, team: to } });
        await Promise.all([changed(), refresh("/orgs/{org_id}/report")]);
      };
      const idsFrom = (was: string | null) =>
        members.filter((m) => m.team === was).map((m) => m.user.id);
      const before = new Set(members.map((m) => m.team).filter((was) => was !== team));
      try {
        await put(
          members.map((m) => m.user.id),
          team,
        );
      } catch (error) {
        toastError(error);
        return false;
      }
      const [first, ...others] = members;
      toast(
        others.length
          ? `${count(members.length)} people are ${now}`
          : `${first?.user.name} is ${now}`,
        {
          label: "Undo",
          run: async () => {
            for (const was of before) await put(idsFrom(was), was).catch(toastError);
          },
        },
      );
      return true;
    },

    async remove(m: Pick<Member, "user">): Promise<boolean> {
      const mine = m.user.id === me.id;
      const { data } = await http
        .GET("/orgs/{org_id}/members/{user_id}", pathOf(m))
        .catch(() => ({ data: undefined }));
      const open = data?.open_tasks ?? 0;
      const who = mine ? "you" : m.user.name;
      const { data: work } =
        open && manages
          ? await http
              .GET("/orgs/{org_id}/members/{user_id}/open-work", pathOf(m))
              .catch(() => ({ data: undefined }))
          : { data: undefined };
      const names = Object.fromEntries((data?.projects ?? []).map((p) => [p.id, p.name]));
      const next = work?.people.length ? whoGoesOn(work, names) : undefined;
      const tasks =
        open && !next
          ? `${plural(open, "task")} that ${who} ${mine ? "have" : "has"} open go${open === 1 ? "es" : ""} back to the queue for others. `
          : "";
      const provider = data?.let_in_by;
      const back = mine
        ? `To come back, ${provider ? `sign in with ${provider}` : "you need a new invitation"}.`
        : provider
          ? `Take them out of ${provider} as well: whoever can sign in there comes back.`
          : `To come back, ${who} needs a new invitation.`;
      const how = await mayRemove([m], who, {
        title: mine ? `Leave ${org.name}?` : `Remove ${m.user.name}?`,
        body: `${tasks}Everything ${who} labeled stays. Access ends at once, also for ${mine ? "your" : "their"} personal API keys. ${back}`,
        action: mine ? "Leave" : "Remove",
        field: next?.field,
      });
      if (!how) return false;
      const query = { ...how, give_to: next?.chosen()?.id };
      try {
        await http.DELETE("/orgs/{org_id}/members/{user_id}", withKeys(m, query));
      } catch (error) {
        toastError(error);
        return false;
      }
      await listsChanged(); // there is nothing more to load about the person
      toast(mine ? `You left ${org.name}` : `${m.user.name} is removed${next?.told() ?? ""}`);
      if (mine) go("/");
      return true;
    },

    /** Whether a link of ours can give them a password. Single sign-on has none to forget. */
    canGetPassword: (m: Member) =>
      manages && canGive(m.role) && m.user.id !== me.id && m.mfa_enabled !== null,

    /** The link that was just made, until somebody has copied it. */
    passwordLink,
    forgetPasswordLink: () => setPasswordLink(null),

    /** For somebody who forgot their password where no email goes out. */
    async makePasswordLink(m: Member) {
      const { data } = await http
        .POST("/orgs/{org_id}/members/{user_id}/password-link", pathOf(m))
        .catch((error) => {
          toastError(error);
          return { data: undefined };
        });
      if (data) setPasswordLink({ name: m.user.name, link: data.link });
    },

    /** For somebody who lost their phone and their recovery codes. */
    async turnOffTwoStep(m: Member) {
      const yes = await confirm({
        title: `Turn off two-step sign-in of ${m.user.name}?`,
        body: "Do this when they lost their phone and their recovery codes. Their password alone signs them in then, so make sure that it is really them who asks. They can set it up again in their account.",
        action: "Turn off",
        danger: true,
      });
      if (!yes) return;
      try {
        await http.DELETE("/orgs/{org_id}/members/{user_id}/two-step", pathOf(m));
      } catch (error) {
        return toastError(error);
      }
      await changed();
      toast(`${m.user.name} signs in with a password only now`);
    },

    async removeAll(members: Member[]): Promise<boolean> {
      const how = await mayRemove(members, "they", {
        title: `Remove ${plural(members.length, "person", "people")}?`,
        body: "Their open tasks go back to the queue for others. Everything they labeled stays. Access ends at once, also for their personal API keys. To come back, they need a new invitation, or single sign-on that still lets them in.",
        action: "Remove",
      });
      if (!how) return false;
      const done = await each(members, (m) =>
        http.DELETE("/orgs/{org_id}/members/{user_id}", withKeys(m, how)),
      );
      if (done) toast(`${plural(done, "person is", "people are")} removed`);
      return true;
    },
  };
}
