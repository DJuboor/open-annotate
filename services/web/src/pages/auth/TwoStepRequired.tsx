import { type FormEvent, type ReactNode, useState } from "react";
import { api, refresh, type Schemas } from "@/api/client";
import { listed } from "@/lib/format";
import { useLeaving } from "@/lib/leave";
import { AppKey, RecoveryCodes } from "@/pages/account/TwoStep";
import { Answer, AuthPage, FormError, Go } from "./Frame";

/** Sets up two-step sign-in where organizations open only with it. */
export function TwoStepRequired({
  me,
  organizations,
  onBusy,
  children,
}: {
  me: Schemas["Me"];
  /** The names of those that ask for it. */
  organizations: string[];
  /** Whether codes are on screen that nobody can see again. */
  onBusy: (busy: boolean) => void;
  /** What else somebody can do here. */
  children: ReactNode;
}) {
  const [code, setCode] = useState("");
  const start = api.useMutation("post", "/me/mfa");
  const enable = api.useMutation("post", "/me/mfa/enable", {
    onMutate: () => onBusy(true),
    onError: () => {
      onBusy(false);
      setCode("");
    },
  });
  useLeaving(enable.data ? "Your recovery codes are shown only once. Save them first." : null);

  if (enable.data) {
    return (
      <AuthPage
        title="Save your recovery codes"
        description="They are shown only once. If you lose your phone, each of them lets you in one time."
        step={[2, 2]}
      >
        <RecoveryCodes
          codes={enable.data.codes}
          email={me.email}
          onDone={() => refresh("/me").then(() => onBusy(false))}
        />
      </AuthPage>
    );
  }
  if (start.data) {
    const send = (code: string) => enable.mutate({ body: { code } });
    const type = (text: string) => {
      const digits = text.replace(/\D/g, "").slice(0, 6);
      setCode(digits);
      if (digits.length === 6 && digits !== code && !enable.isPending) send(digits);
    };
    const submit = (event: FormEvent) => {
      event.preventDefault();
      if (code.length === 6 && !enable.isPending) send(code);
    };
    return (
      <AuthPage
        title="Add this account to your phone"
        description="Use an authenticator app, such as 1Password, Google Authenticator or Aegis. Then type the six digits that it shows."
        step={[1, 2]}
      >
        <form onSubmit={submit} noValidate>
          <AppKey {...start.data} />
          <div className="mt-6">
            <Answer
              label="Code that the app shows"
              placeholder="Six digits"
              autoComplete="one-time-code"
              inputMode="numeric"
              value={code}
              onChange={(e) => type(e.target.value)}
              className="num"
            />
          </div>
          <div className="mt-4 empty:hidden">
            {!enable.isPending && <FormError error={enable.error} />}
          </div>
          <Go loading={enable.isPending} disabled={code.length < 6} className="mt-4 w-full">
            Turn it on
          </Go>
          {children}
        </form>
      </AuthPage>
    );
  }
  return (
    <AuthPage
      title="Set up two-step sign-in"
      description={`${listed(organizations)} ${organizations.length === 1 ? "opens" : "open"} only with a code from your phone, asked for after your password. Set it up once, and you are in.`}
    >
      <FormError error={start.error} />
      <Go type="button" loading={start.isPending} onClick={() => start.mutate({})}>
        Set it up
      </Go>
      {children}
    </AuthPage>
  );
}
