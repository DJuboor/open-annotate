import { ExternalLink } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Navigate, useNavigate } from "react-router";
import { ApiError, api, queries } from "@/api/client";
import { useAddress } from "@/lib/address";
import { LoadError, Notice, OutsideLink, TextButton } from "@/ui";
import { AuthPage } from "./Frame";
import { safeNext } from "./next";
import { OpenDemo } from "./OpenDemo";
import { SignInForm, withNext } from "./SignInForm";

/** Why single sign-on failed, what to do about it, and who can. The codes come from sso.py. */
const SSO_ERRORS: Record<string, [title: string, text: string]> = {
  unavailable: [
    "Single sign-on is turned off here",
    "Sign in with your password, or ask an owner of your organization to turn it on again.",
  ],
  unreachable: [
    "Your organization's sign-in service does not answer",
    "Try again in a few minutes. If it stays like this, tell the people who run that service.",
  ],
  misconfigured: [
    "Single sign-on is not set up correctly",
    "You cannot fix this yourself. Ask an owner of your organization to check it in Settings, Sign-in.",
  ],
  denied: [
    "You were not let in",
    "Signing in was canceled, or your organization has not given you access to OpenAnnotate. Try again, or ask the people who manage your work account.",
  ],
  expired: [
    "Signing in took too long",
    "The attempt is no longer valid, or it began in another browser. Start again from here.",
  ],
  invalid: [
    "The answer of your sign-in service could not be trusted",
    "Start again from here. If it happens twice, ask an owner of your organization to check the certificate and addresses in Settings, Sign-in.",
  ],
  email_missing: [
    "Your sign-in service did not say who you are",
    "It has to send your email address. Ask an owner of your organization to add it to what the service sends.",
  ],
  email_unverified: [
    "Your email address is not verified",
    "Confirm it at your sign-in service, then sign in again.",
  ],
  email_not_allowed: [
    "Your email address is not allowed here",
    "This organization only admits addresses of certain domains. Use your work account, or ask an owner to add your domain.",
  ],
  not_invited: [
    "Only people who were invited can join",
    "Ask an owner to invite you under Members, with the email address of the account you just used.",
  ],
  account_disabled: [
    "This account cannot sign in any more",
    "Ask whoever runs this server to let it in again.",
  ],
  account_conflict: [
    "Your email address belongs to another account here",
    "Ask an owner of your organization to remove that member. After that, sign in again to join with your own account.",
  ],
  too_many_attempts: ["Too many attempts", "Wait a few minutes, then sign in again."],
};

export default function SignIn() {
  const address = useAddress();
  const go = useNavigate();
  const status = api.useQuery("get", "/auth/status");
  // What somebody saw in one copy of the demo has another address in the next.
  const next = status.data?.demo ? "/" : safeNext(address.one("next"));
  const me = api.useQuery("get", "/me", {}, { retry: false, staleTime: 0 });
  const code = address.one("sso_error");
  const [withPassword, setWithPassword] = useState(false);

  if (status.error) {
    return <LoadError error={status.error} retry={status.refetch} className="pt-40" />;
  }
  if (!status.data || me.isPending) return null;
  if (status.data.needs_setup) return <Navigate to="/setup" replace />;
  if (me.isSuccess && !me.isFetching) return <Navigate to={next} replace />;

  const onDone = () => {
    queries.clear(); // what somebody else may have looked at in this browser
    go(next, { replace: true });
  };
  if (status.data.demo) return <OpenDemo onDone={onDone} />;
  const refusal = code
    ? (SSO_ERRORS[code] ?? ["Single sign-on did not work", "Start again from here."])
    : null;
  const notice = refusal && (
    <Notice tone="bad" title={refusal[0]}>
      {refusal[1]}
    </Notice>
  );
  const needsCode = me.error instanceof ApiError && me.error.code === "mfa_required";
  const hub = status.data.space?.sign_in_url;
  if (hub && !withPassword && !needsCode) {
    return (
      <WithHuggingFace
        url={withNext(hub, next)}
        notice={notice}
        onPassword={() => setWithPassword(true)}
      />
    );
  }
  return <SignInForm notice={notice} next={next} startWithCode={needsCode} onDone={onDone} />;
}

/** In a Space of Hugging Face. Its sign-in page refuses to be shown in a frame, as this one may be. */
function WithHuggingFace({
  url,
  notice,
  onPassword,
}: {
  url: string;
  notice: ReactNode;
  onPassword: () => void;
}) {
  const isFramed = window.self !== window.top;
  return (
    <AuthPage
      title="Sign in"
      description={
        isFramed
          ? "Use your account at Hugging Face. OpenAnnotate then opens in a tab of its own."
          : "Use your account at Hugging Face."
      }
    >
      {notice && <div className="mb-6">{notice}</div>}
      <OutsideLink
        href={url}
        target={isFramed ? "_blank" : "_self"}
        icon={isFramed ? ExternalLink : undefined}
        variant="primary"
        size="lg"
        className="w-full"
      >
        Sign in with Hugging Face
      </OutsideLink>
      <TextButton
        className="mt-6 text-accent-ink text-body underline-offset-3 hover:underline pointer-coarse:min-h-11"
        onClick={onPassword}
      >
        Use a password
      </TextButton>
    </AuthPage>
  );
}
