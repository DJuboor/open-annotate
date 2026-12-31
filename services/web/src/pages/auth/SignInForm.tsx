/** Signing in, one question after the other: email, password, the code of the second step. */
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { api, http, queries } from "@/api/client";
import { cn } from "@/lib/cn";
import { TextButton } from "@/ui";
import { Answer, AuthPage, FormError, fieldError, Go, isEmail, NO_EMAIL } from "./Frame";

type Step = "email" | "password" | "code" | "sso";

export function SignInForm({
  title = "Sign in",
  description = "What is your email address?",
  notice,
  email: fixedEmail,
  startWithCode = false,
  next,
  action = "Sign in",
  onDone,
}: {
  title?: string;
  description?: ReactNode;
  /** What went wrong before, above the first question. */
  notice?: ReactNode;
  /** When only one account will do, such as the one an invitation is for. */
  email?: string;
  /** The password was right already, and the page was loaded again. */
  startWithCode?: boolean;
  /** Where an identity provider sends people back to. */
  next: string;
  action?: string;
  onDone: () => void;
}) {
  const first = fixedEmail ? "password" : "email";
  const [step, setStep] = useState<Step>(startWithCode ? "code" : first);
  const [email, setEmail] = useState(fixedEmail ?? "");
  if (step === "code") {
    const back = async () => {
      await http.POST("/auth/logout").catch(() => {});
      queries.removeQueries({ queryKey: ["get", "/me"] });
      setStep(first);
    };
    return <CodeStep action={action} onDone={onDone} onBack={back} />;
  }
  if (step === "sso") {
    return <SsoStep email={email} setEmail={setEmail} next={next} onBack={() => setStep(first)} />;
  }
  return (
    <PasswordSteps
      title={title}
      description={description}
      notice={notice}
      asked={step}
      setAsked={setStep}
      email={email}
      setEmail={setEmail}
      isFixed={!!fixedEmail}
      next={next}
      action={action}
      onDone={(needsCode) => (needsCode ? setStep("code") : onDone())}
    />
  );
}

const LINKS = "mt-6 flex flex-wrap justify-between gap-x-6 gap-y-1 text-body";
const LINK =
  "inline-flex items-center rounded-xs text-accent-ink underline-offset-3 hover:underline pointer-coarse:min-h-11";

/**
 * Email, then password. Both fields are always there, so that a password manager fills in both at
 * once, and then the first button signs in. When the organization of an address has a provider, its
 * button comes before the password, which people of that organization may not have.
 */
function PasswordSteps({
  title,
  description,
  notice,
  asked,
  setAsked,
  email,
  setEmail,
  isFixed,
  next,
  action,
  onDone,
}: {
  title: string;
  description?: ReactNode;
  notice?: ReactNode;
  asked: "email" | "password";
  setAsked: (step: Step) => void;
  email: string;
  setEmail: (email: string) => void;
  isFixed: boolean;
  next: string;
  action: string;
  onDone: (needsCode: boolean) => void;
}) {
  const [password, setPassword] = useState("");
  const [wrong, setWrong] = useState<string>();
  const [leaving, setLeaving] = useState(false);
  const emailField = useRef<HTMLInputElement>(null);
  const passwordField = useRef<HTMLInputElement>(null);
  const providerButton = useRef<HTMLButtonElement>(null);
  const { data: status } = api.useQuery("get", "/auth/status");
  const signIn = api.useMutation("post", "/auth/login", {
    onSuccess: ({ mfa_required }) => onDone(mfa_required),
    onError: (error) => {
      const isEmailWrong = !isFixed && !!fieldError(error, "email");
      setAsked(isEmailWrong ? "email" : "password");
      setTimeout(() => (isEmailWrong ? emailField : passwordField).current?.select());
    },
  });
  // Where people of this address sign in. Most installations have no provider at all.
  const provider = api.useMutation("get", "/auth/sso");
  useEffect(() => {
    const field = asked === "email" ? emailField : passwordField;
    (providerButton.current ?? field.current)?.focus({ preventScroll: true });
  }, [asked]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!isEmail(email)) {
      setWrong(NO_EMAIL);
      return emailField.current?.focus();
    }
    if (asked === "password" || password)
      return signIn.mutate({ body: { email: email.trim(), password } });
    if (!status?.sso) return setAsked("password");
    const asks = { params: { query: { email: email.trim() } } };
    provider.mutate(asks, { onSettled: () => setAsked("password") });
  };
  const isFirst = asked === "email";
  const url = isFirst ? undefined : provider.data?.url;
  const mail = <strong className="font-[560] text-ink">{email}</strong>;
  return (
    <AuthPage
      title={isFixed || isFirst ? title : url ? "How do you sign in?" : "Enter your password"}
      description={
        isFixed ? (
          <>
            {description} You have an account already: {mail}.
          </>
        ) : isFirst ? (
          description
        ) : (
          <>For {mail}</>
        )
      }
      onBack={isFirst || isFixed ? undefined : () => setAsked("email")}
    >
      <form onSubmit={submit} noValidate>
        {isFirst && notice && <div className="mb-6">{notice}</div>}
        <div className={cn(!isFirst && "sr-only")} aria-hidden={!isFirst}>
          <Answer
            ref={emailField}
            label="Email"
            type="email"
            name="email"
            autoComplete="username"
            placeholder="name@example.com"
            tabIndex={isFirst ? 0 : -1}
            readOnly={!isFirst}
            value={email}
            error={wrong ?? fieldError(signIn.error, "email")}
            onChange={(e) => {
              setEmail(e.target.value);
              setWrong(undefined);
              if (signIn.error) signIn.reset();
              provider.reset();
            }}
          />
        </div>
        {url && (
          <>
            <Go
              ref={providerButton}
              type="button"
              loading={leaving}
              onClick={() => {
                setLeaving(true);
                window.location.assign(withNext(url, next));
              }}
            >
              Use single sign-on
            </Go>
            <p className="my-6 flex items-center gap-4 text-body text-ink-3 before:h-px before:flex-1 before:bg-line after:h-px after:flex-1 after:bg-line">
              or with a password
            </p>
          </>
        )}
        <div className={cn(isFirst && "sr-only")} aria-hidden={isFirst}>
          <Answer
            ref={passwordField}
            label="Password"
            type="password"
            name="password"
            autoComplete="current-password"
            tabIndex={isFirst ? -1 : 0}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        {!isFirst && signIn.error && !signIn.isPending && (
          <div className="mt-4">
            <FormError error={signIn.error} />
          </div>
        )}
        <Go
          loading={signIn.isPending || provider.isPending}
          variant={url ? "secondary" : "primary"}
          className="mt-4 w-full"
        >
          {isFirst ? "Continue" : action}
        </Go>
        <div className={LINKS}>
          {!isFirst && (
            <Link to={`/reset?email=${encodeURIComponent(email.trim())}`} className={LINK}>
              Forgot your password?
            </Link>
          )}
          {status?.sso && !url && (
            <TextButton className={LINK} onClick={() => setAsked("sso")}>
              Use single sign-on
            </TextButton>
          )}
        </div>
      </form>
    </AuthPage>
  );
}

function CodeStep({
  action,
  onDone,
  onBack,
}: {
  action: string;
  onDone: () => void;
  onBack: () => void;
}) {
  const [recovery, setRecovery] = useState(false);
  const [code, setCode] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const confirm = api.useMutation("post", "/auth/mfa", {
    onSuccess: onDone,
    onError: () => {
      if (!recovery) setCode("");
      field.current?.focus();
    },
  });
  const send = (code: string) => confirm.mutate({ body: { code } });
  // biome-ignore lint/correctness/useExhaustiveDependencies: the other kind of code is typed next
  useEffect(() => field.current?.focus(), [recovery]);
  const type = (text: string) => {
    if (recovery || /[a-z]/i.test(text)) {
      setRecovery(true);
      return setCode(text);
    }
    const digits = text.replace(/\D/g, "").slice(0, 6);
    setCode(digits);
    if (digits.length === 6 && digits !== code && !confirm.isPending) send(digits);
  };
  const isComplete = recovery ? code.trim().length >= 16 : code.length === 6;
  return (
    <AuthPage
      title={recovery ? "Enter a recovery code" : "Enter the six digits"}
      description={
        recovery
          ? "One of the codes you saved when you turned on two-step sign-in. Each works once."
          : "Your authenticator app shows a new code every 30 seconds."
      }
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (isComplete && !confirm.isPending) send(code.trim());
        }}
      >
        <Answer
          ref={field}
          label={recovery ? "Recovery code" : "Code from your authenticator app"}
          name="code"
          autoComplete={recovery ? "off" : "one-time-code"}
          inputMode={recovery ? "text" : "numeric"}
          spellCheck={false}
          autoCapitalize="none"
          value={code}
          onChange={(e) => type(e.target.value)}
          className={
            recovery ? "font-mono" : "num h-18 pl-[0.4em] text-center text-title! tracking-[0.4em]"
          }
        />
        {confirm.error && !confirm.isPending && (
          <div className="mt-4">
            <FormError error={confirm.error} />
          </div>
        )}
        <Go loading={confirm.isPending} disabled={!isComplete} className="mt-4 w-full">
          {action}
        </Go>
        <div className={LINKS}>
          <TextButton
            className={LINK}
            onClick={() => {
              setRecovery(!recovery);
              setCode("");
              confirm.reset();
            }}
          >
            {recovery ? "Use your authenticator app" : "Use a recovery code"}
          </TextButton>
          <TextButton className={LINK} onClick={onBack}>
            Use another account
          </TextButton>
        </div>
      </form>
    </AuthPage>
  );
}

function SsoStep({
  email,
  setEmail,
  next,
  onBack,
}: {
  email: string;
  setEmail: (email: string) => void;
  next: string;
  onBack: () => void;
}) {
  const [error, setError] = useState<unknown>(null);
  const [leaving, setLeaving] = useState(false);
  const leave = async () => {
    setLeaving(true);
    try {
      const { data } = await http.GET("/auth/sso", { params: { query: { email } } });
      window.location.assign(withNext(data!.url, next));
    } catch (problem) {
      setError(problem);
      setLeaving(false);
    }
  };
  // Whoever entered their address before is not asked again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only once, with what was entered before
  useEffect(() => {
    if (isEmail(email)) void leave();
  }, []);
  return (
    <AuthPage
      title="What is your work email?"
      description="You sign in on the page of your organization and come back here."
      onBack={onBack}
    >
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void leave();
        }}
      >
        <Answer
          label="Work email"
          type="email"
          name="email"
          autoComplete="username"
          autoFocus
          value={email}
          error={fieldError(error, "email")}
          onChange={(e) => setEmail(e.target.value)}
        />
        <div className="mt-4 empty:hidden">
          <FormError error={error} />
        </div>
        <Go loading={leaving} className="mt-4 w-full">
          Continue
        </Go>
        <div className={LINKS}>
          <TextButton className={LINK} onClick={onBack}>
            Use a password
          </TextButton>
        </div>
      </form>
    </AuthPage>
  );
}

/** The address that starts single sign-on, with the page to come back to. */
export function withNext(url: string, next: string): string {
  return `${url}${url.includes("?") ? "&" : "?"}next=${encodeURIComponent(next)}`;
}
