import { type FormEvent, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { api, http, queries, type Schemas } from "@/api/client";
import { listed } from "@/lib/format";
import { switchOrg } from "@/shell/me";
import { Button } from "@/ui";
import { Answer, AuthPage, FormError, fieldError, Go } from "./Frame";
import { withNext } from "./SignInForm";
import { TwoStepRequired } from "./TwoStepRequired";

/** In place of the app, for people who are signed in and may open no organization right now. */
export function NoOrganization({
  me,
  isBusy,
  onBusy,
}: {
  me: Schemas["Me"];
  /** Something is on screen that must not go away by itself, although an organization opens now. */
  isBusy: boolean;
  onBusy: (busy: boolean) => void;
}) {
  const { pathname, search } = useLocation();
  const go = useNavigate();
  const [name, setName] = useState("");
  const create = api.useMutation("post", "/orgs", {
    onSuccess: (org) => {
      switchOrg(org.id);
      queries.clear();
      go("/", { replace: true });
    },
  });
  const signOut = async () => {
    await http.POST("/auth/logout").catch(() => {});
    queries.clear();
    go("/sign-in", { replace: true });
  };
  const locked = me.locked_organizations ?? [];
  const signOutButton = (
    <Button variant="ghost" size="lg" onClick={signOut} className="mt-2 w-full">
      Sign out
    </Button>
  );

  const bySso = locked.filter((org) => org.needs === "sso");
  const withCode = locked.filter((org) => org.needs === "two_step").map((org) => org.name);
  const signIns = bySso.map((org) =>
    org.sign_in_url ? (
      <Button
        key={org.id}
        variant={org === locked[0] && !withCode.length ? "primary" : "secondary"}
        size="lg"
        className="mt-3 w-full"
        onClick={() => window.location.assign(withNext(org.sign_in_url!, pathname + search))}
      >
        <span className="truncate">Sign in to {org.name}</span>
      </Button>
    ) : (
      <p key={org.id} className="mt-4 text-body text-ink-2">
        {org.name} has no sign-in service that works. Ask one of its owners for help.
      </p>
    ),
  );

  if (withCode.length || isBusy) {
    return (
      <TwoStepRequired me={me} organizations={withCode} onBusy={onBusy}>
        {signIns}
        {signOutButton}
      </TwoStepRequired>
    );
  }
  if (bySso.length) {
    return (
      <AuthPage
        title="Use single sign-on"
        description={`Your password is right, but ${listed(bySso.map((org) => org.name))} ${bySso.length === 1 ? "lets" : "let"} people in only with the account they have at the company.`}
      >
        {signIns}
        {signOutButton}
      </AuthPage>
    );
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    create.mutate({ body: { name } });
  };
  return (
    <AuthPage
      title="You are in no organization"
      description={
        me.account_locked
          ? `Ask somebody to invite ${me.email}.`
          : `Ask somebody to invite ${me.email}, or start an organization of your own.`
      }
    >
      {me.account_locked ? (
        signOutButton
      ) : (
        <form onSubmit={submit} noValidate>
          <Answer
            label="Name of the organization"
            placeholder="Name of the organization"
            error={fieldError(create.error, "name")}
            maxLength={200}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <div className="mt-4 empty:hidden">
            <FormError error={create.error} />
          </div>
          <Go loading={create.isPending} className="mt-4 w-full">
            Create organization
          </Go>
          {signOutButton}
        </form>
      )}
    </AuthPage>
  );
}
