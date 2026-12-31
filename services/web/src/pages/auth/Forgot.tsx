import { type FormEvent, useState } from "react";
import { useNavigate } from "react-router";
import { api } from "@/api/client";
import { useAddress } from "@/lib/address";
import { Button, ButtonLink, Code, LoadError } from "@/ui";
import { Answer, AuthPage, FormError, fieldError, Go, isEmail, NO_EMAIL } from "./Frame";

/** Asks for a link to choose a new password, or says who can make one. */
export default function Forgot() {
  const status = api.useQuery("get", "/auth/status");
  const [email, setEmail] = useState(useAddress().one("email") ?? "");
  const [wrong, setWrong] = useState<string>();
  const go = useNavigate();
  const back = () => go("/sign-in");
  const ask = api.useMutation("post", "/auth/reset");
  if (status.error) {
    return <LoadError error={status.error} retry={status.refetch} className="pt-40" />;
  }
  if (!status.data) return null;

  if (!status.data.mail) {
    const account = /^[\w.+@-]+$/.test(email) ? email : "you@example.com";
    return (
      <AuthPage
        title="Ask an owner of your organization for a link"
        description="This installation does not send email. They find it under Members, in the menu beside your name. It works once, for one hour."
        onBack={back}
      >
        <p className="mb-2 text-body text-ink-2">
          An owner yourself? This command prints a link, on the computer that runs OpenAnnotate:
        </p>
        <Code className="[&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere]">
          {`openannotate-server reset-link ${account}`}
        </Code>
        <ButtonLink to="/sign-in" size="lg" className="mt-5 w-full">
          Back to sign in
        </ButtonLink>
      </AuthPage>
    );
  }
  if (ask.isSuccess) {
    return (
      <AuthPage
        title="Look in your inbox"
        description={`If ${email} has an account, a link to choose a new password is on its way. It works for one hour.`}
      >
        <p className="mb-6 text-body text-ink-2">
          Nothing after a few minutes? Look in the spam folder, or check the address.
        </p>
        <div className="flex flex-wrap gap-2">
          <ButtonLink to="/sign-in" size="lg">
            Back to sign in
          </ButtonLink>
          <Button variant="ghost" size="lg" onClick={() => ask.reset()}>
            Use another address
          </Button>
        </div>
      </AuthPage>
    );
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!isEmail(email)) return setWrong(NO_EMAIL);
    ask.mutate({ body: { email: email.trim() } });
  };
  return (
    <AuthPage
      title="Forgot your password?"
      description="Which email address do you sign in with? We send you a link to choose a new password."
      onBack={back}
    >
      <form onSubmit={submit} noValidate>
        <Answer
          label="Email"
          type="email"
          name="email"
          autoComplete="username"
          autoFocus
          value={email}
          error={wrong ?? fieldError(ask.error, "email")}
          onChange={(e) => {
            setEmail(e.target.value);
            setWrong(undefined);
          }}
        />
        <div className="mt-4 empty:hidden">
          <FormError error={ask.error} />
        </div>
        <Go loading={ask.isPending} className="mt-4 w-full">
          Send the link
        </Go>
      </form>
    </AuthPage>
  );
}
