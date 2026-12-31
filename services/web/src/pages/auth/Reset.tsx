import { type FormEvent, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { ApiError, api, http, queries } from "@/api/client";
import { ButtonLink, LoadError } from "@/ui";
import { Answer, AuthPage, FormError, fieldError, Go } from "./Frame";

/** Where the link for a forgotten password leads. */
export default function Reset() {
  const { token = "" } = useParams();
  const go = useNavigate();
  const params = { path: { token } };
  const link = api.useQuery("get", "/auth/reset/{token}", { params }, { retry: false });
  const [password, setPassword] = useState("");
  const [signingIn, setSigningIn] = useState(false);
  const change = api.useMutation("post", "/auth/reset/{token}");

  const problem = change.error ?? link.error;
  if (problem instanceof ApiError && problem.status === 410) {
    return (
      <AuthPage
        title="This link no longer works"
        description="It was used already, a newer password was set, or it is more than an hour old."
      >
        <div className="flex flex-wrap gap-2">
          <ButtonLink to="/reset" variant="primary" size="lg">
            Get a new link
          </ButtonLink>
          <ButtonLink to="/sign-in" size="lg">
            Sign in
          </ButtonLink>
        </div>
      </AuthPage>
    );
  }
  if (link.error) return <LoadError error={link.error} retry={link.refetch} className="pt-40" />;
  if (!link.data) return null;

  const { email } = link.data;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const changed = await change.mutateAsync({ params, body: { password } }).then(
      () => true,
      () => false,
    );
    if (!changed) return;
    setSigningIn(true);
    // The new password is known here, so nobody has to type it twice. If a code is needed too,
    // or this fails, the sign-in page takes over.
    await http.POST("/auth/login", { body: { email, password } }).catch(() => {});
    queries.clear();
    go("/", { replace: true });
  };
  return (
    <AuthPage
      title="Choose a new password"
      description={
        <>
          For <strong className="font-[560] text-ink">{email}</strong>. You will be signed out
          everywhere else.
        </>
      }
    >
      <form onSubmit={submit} noValidate>
        {/* Tells password managers which account the new password belongs to. */}
        <input type="text" name="username" autoComplete="username" value={email} readOnly hidden />
        <Answer
          label="New password"
          hint="At least 10 characters"
          error={fieldError(change.error, "password")}
          type="password"
          name="password"
          autoComplete="new-password"
          autoFocus
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <div className="mt-4 empty:hidden">
          <FormError error={change.error} />
        </div>
        <Go loading={change.isPending || signingIn} className="mt-4 w-full">
          Change password and sign in
        </Go>
      </form>
    </AuthPage>
  );
}
