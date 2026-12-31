/** Who is signed in, and the organization they are looking at. */
import { createContext, type ReactNode, use, useEffect, useState } from "react";
import { Navigate, useLocation, useMatch } from "react-router";
import { create } from "zustand";
import { ApiError, api, http, type Permission, refresh, type Schemas } from "@/api/client";
import { NoOrganization } from "@/pages/auth/NoOrganization";
import { ButtonLink, Dialog, LoadError } from "@/ui";

export type Me = Schemas["Me"];
export type Org = Schemas["OrgAccess"];

const MeContext = createContext<Me | null>(null);

const KEY = "oa-org";
const useChosenOrg = create<{ id: string | null }>()(() => ({ id: localStorage.getItem(KEY) }));

/** Looks at another organization from now on. */
export function switchOrg(id: string): void {
  if (useChosenOrg.getState().id === id) return;
  localStorage.setItem(KEY, id);
  useChosenOrg.setState({ id });
}

/** Tells the server what the clock shows here. Work counts on the day that it is here. */
function useClock(me: Me | undefined): void {
  const here = -new Date().getTimezoneOffset();
  const isOther = me !== undefined && me.utc_offset !== here;
  useEffect(() => {
    if (!isOther) return;
    const told = http.PUT("/me/clock", { body: { utc_offset: here } });
    told.then(
      () => refresh("/me"),
      () => {}, // the next visit tells it
    );
  }, [isOther, here]);
}

/** Shows its children to people who are signed in, and the sign-in page to everybody else. */
export function SignedIn({ children }: { children: ReactNode }) {
  const { data: me, error, refetch } = api.useQuery("get", "/me", {}, { staleTime: 60_000 });
  const { pathname, search } = useLocation();
  const labeling = useMatch("/tasks/:taskId");
  const [settingUp, setSettingUp] = useState(false);
  const signedOut = error instanceof ApiError && error.status === 401;
  useClock(me);

  if (signedOut && !(me && labeling && !me.visit)) {
    const next = pathname === "/" ? "" : `?next=${encodeURIComponent(pathname + search)}`;
    return <Navigate to={`/sign-in${next}`} state={{ hasEnded: !!me?.visit }} replace />;
  }
  if (!me) return error ? <LoadError error={error} retry={refetch} className="pt-40" /> : null;
  if (!me.organizations.length || settingUp) {
    return <NoOrganization me={me} isBusy={settingUp} onBusy={setSettingUp} />;
  }
  return (
    <MeContext value={me}>
      {children}
      {/* Leaving the editor would interrupt somebody's work, so they sign in next to it. */}
      <Dialog
        open={signedOut}
        onOpenChange={() => void refetch()}
        title="You have been signed out"
        description="Your changes are kept in this browser. Sign in again, then come back to this tab to go on."
        footer={
          <ButtonLink to="/sign-in" target="_blank" variant="primary">
            Sign in
          </ButtonLink>
        }
      />
    </MeContext>
  );
}

export function useMe(): Me {
  const me = use(MeContext);
  if (!me) throw new Error("useMe works only inside SignedIn");
  return me;
}

/** The organization somebody is looking at. SignedIn pages can rely on there being one. */
export function useOrg(): Org {
  const { organizations } = useMe();
  const id = useChosenOrg((s) => s.id);
  const org = organizations.find((o) => o.id === id) ?? organizations[0];
  if (!org) throw new Error("This account belongs to no organization");
  return org;
}

/** Whether the person may do something in the organization. For projects, see useProject. */
export function useCan(permission: Permission): boolean {
  return useOrg().permissions.includes(permission);
}
