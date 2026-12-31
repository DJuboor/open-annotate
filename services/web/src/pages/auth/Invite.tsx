import { type FormEvent, useState } from "react";
import { useParams } from "react-router";
import { ApiError, api, http } from "@/api/client";
import { switchOrg } from "@/shell/me";
import { Button, ButtonLink, LoadError } from "@/ui";
import { Answer, AuthPage, FormError, fieldError, Go } from "./Frame";
import { SignInForm, withNext } from "./SignInForm";

/** Where an invitation leads: join with the account one has, or make one. */
export default function Invite() {
  const { token = "" } = useParams();
  const params = { path: { token } };
  const invitation = api.useQuery("get", "/invitations/{token}", { params }, { retry: false });
  const me = api.useQuery("get", "/me", {}, { retry: false });
  const accept = api.useMutation("post", "/invitations/{token}/accept", {
    onSuccess: () => {
      if (invitation.data) switchOrg(invitation.data.organization_id);
      window.location.replace("/"); // forgets this link, which nobody can use again
    },
  });
  const joining = accept.isPending || accept.isSuccess;

  if (me.isPending || invitation.isPending) return null;
  if (invitation.error) {
    const { error } = invitation;
    const isOver = error instanceof ApiError && (error.status === 410 || error.status === 404);
    if (!isOver) return <LoadError error={error} retry={invitation.refetch} className="pt-40" />;
    return <Over error={error} isSignedIn={!!me.data} />;
  }

  const { organization, email, role, invited_by, has_account, sign_in_url } = invitation.data;
  const from = invited_by ? `${invited_by} invited you` : "You are invited";
  const description = `${from} to join as ${role}.`;
  const join = () => accept.mutate({ params, body: {} });

  if (me.data && me.data.email !== email) {
    const signOut = async () => {
      await http.POST("/auth/logout").catch(() => {});
      window.location.reload(); // forgets everything about the other account
    };
    return (
      <AuthPage
        title={`Join ${organization}`}
        description={
          <>
            This invitation is for <strong className="font-[560] text-ink">{email}</strong>, and you
            are signed in as <strong className="font-[560] text-ink">{me.data.email}</strong>.
          </>
        }
      >
        <div className="flex flex-wrap gap-2">
          <SignOutButton onClick={signOut} />
          <ButtonLink to="/" size="lg">
            Stay signed in
          </ButtonLink>
        </div>
      </AuthPage>
    );
  }
  const title = `Join ${organization}`;
  if (sign_in_url) {
    return (
      <AuthPage
        title={title}
        description={
          <>
            {description} You sign in with the account you have there,{" "}
            <strong className="font-[560] text-ink">{email}</strong>, so there is no password to
            choose.
          </>
        }
      >
        <Go
          type="button"
          className="mt-4 w-full"
          onClick={() => {
            switchOrg(invitation.data.organization_id);
            window.location.assign(withNext(sign_in_url, "/"));
          }}
        >
          Sign in and join
        </Go>
      </AuthPage>
    );
  }
  if (me.data) {
    return (
      <AuthPage
        title={title}
        description={`${description} You are signed in as ${me.data.name}, ${email}.`}
      >
        <FormError error={accept.error} />
        <Go type="button" loading={joining} onClick={join} className="mt-4 w-full">
          Join
        </Go>
      </AuthPage>
    );
  }
  if (has_account || (accept.error as ApiError | null)?.code === "sign_in_first") {
    return (
      <SignInForm
        title={title}
        description={description}
        email={email}
        next="/"
        action="Sign in and join"
        onDone={join}
      />
    );
  }
  return (
    <NewAccount
      title={title}
      description={description}
      email={email}
      error={accept.error}
      pending={joining}
      onSubmit={(body) => accept.mutate({ params, body })}
    />
  );
}

function SignOutButton({ onClick }: { onClick: () => Promise<void> }) {
  const [pending, setPending] = useState(false);
  return (
    <Button
      variant="primary"
      size="lg"
      loading={pending}
      onClick={() => {
        setPending(true);
        void onClick();
      }}
    >
      Sign out and continue
    </Button>
  );
}

function Over({ error, isSignedIn }: { error: ApiError; isSignedIn: boolean }) {
  const [title, text] =
    error.code === "invitation_used"
      ? ["This invitation was used already", "Sign in to open the organization."]
      : error.code === "invitation_expired"
        ? ["This invitation has expired", "Ask the person who invited you to send a new one."]
        : [
            "This invitation no longer works",
            "It was withdrawn or replaced. Look for a newer one, or ask the person who invited you.",
          ];
  return (
    <AuthPage title={title} description={isSignedIn ? undefined : text}>
      <ButtonLink to={isSignedIn ? "/" : "/sign-in"} variant="primary" size="lg">
        {isSignedIn ? "Go to your work" : "Sign in"}
      </ButtonLink>
    </AuthPage>
  );
}

/** Two questions: the name, and a password. The invitation knows the rest. */
function NewAccount({
  title,
  description,
  email,
  error,
  pending,
  onSubmit,
}: {
  title: string;
  description: string;
  email: string;
  error: unknown;
  pending: boolean;
  onSubmit: (body: { name: string; password: string }) => void;
}) {
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [asked, setAsked] = useState<"name" | "password">("name");
  const [wrong, setWrong] = useState<string>();
  const isName = asked === "name" || (!pending && !!fieldError(error, "name"));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (isName && !name.trim()) return setWrong("Enter your name");
    if (asked === "name") return setAsked("password");
    if (password.length < 10) return setWrong("Use at least 10 characters");
    onSubmit({ name, password });
  };
  return (
    <AuthPage
      title={isName ? title : "Choose a password"}
      description={
        isName ? (
          `${description} What is your name?`
        ) : (
          <>
            You sign in with it and <strong className="font-[560] text-ink">{email}</strong>.
          </>
        )
      }
      step={[isName ? 1 : 2, 2]}
      onBack={isName ? undefined : () => setAsked("name")}
    >
      <form onSubmit={submit} noValidate>
        {/* Tells password managers which account the password belongs to. */}
        <input type="text" name="email" autoComplete="username" readOnly hidden value={email} />
        {isName ? (
          <Answer
            key="name"
            label="Your name"
            error={wrong ?? fieldError(error, "name")}
            name="name"
            autoComplete="name"
            autoFocus
            maxLength={200}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setWrong(undefined);
            }}
          />
        ) : (
          <Answer
            key="password"
            label="Password"
            hint="At least 10 characters"
            error={wrong ?? fieldError(error, "password")}
            type="password"
            name="password"
            autoComplete="new-password"
            autoFocus
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              setWrong(undefined);
            }}
          />
        )}
        <div className="mt-4 empty:hidden">
          <FormError error={error} />
        </div>
        <Go loading={pending} className="mt-4 w-full">
          {isName ? "Continue" : "Create account and join"}
        </Go>
      </form>
    </AuthPage>
  );
}
