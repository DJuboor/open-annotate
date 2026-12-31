import { useState } from "react";
import { ApiError, api } from "@/api/client";
import { FormError, fieldError } from "@/pages/auth/Frame";
import { useMe } from "@/shell/me";
import { Actions, Button, Field, Input, Notice, Setting } from "@/ui";
import { SettingForm } from "./SettingForm";

/** The address somebody signs in with. Another one counts once a link that went there was opened. */
export function EmailSetting({ hasPassword }: { hasPassword: boolean }) {
  const { email } = useMe();
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState<string | null>(null);
  return (
    <div>
      <Setting
        title="Email address"
        description={
          <span className="[overflow-wrap:anywhere]">
            {hasPassword ? email : `${email}. To change it, set a password first`}
          </span>
        }
      >
        {!open && hasPassword && <Button onClick={() => setOpen(true)}>Change address</Button>}
      </Setting>
      {asked && !open && asked !== email && (
        <Notice className="mx-5 mb-4" title={`Look into the mailbox of ${asked}`}>
          Open the link in the email within an hour. Until then you sign in with {email}.
        </Notice>
      )}
      {open && (
        <div className="px-4 pt-1 pb-5 sm:px-5">
          <EmailForm
            onDone={(to) => {
              setAsked(to);
              setOpen(false);
            }}
            onClose={() => setOpen(false)}
          />
        </div>
      )}
    </div>
  );
}

function EmailForm({ onDone, onClose }: { onDone: (to: string) => void; onClose: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const change = api.useMutation("post", "/me/email", {
    onSuccess: () => onDone(email.trim().toLowerCase()),
  });
  const error: unknown = change.error;
  const code = error instanceof ApiError ? error.code : null;
  const atEmail =
    code === "email_taken" || code === "same_email"
      ? change.error?.message
      : fieldError(error, "email");
  const atPassword = code === "wrong_password" ? "This is not your password" : undefined;
  return (
    <SettingForm onSubmit={() => change.mutate({ body: { email, password } })}>
      <Field
        label="New address"
        hint="It gets a link to open, so we know it is yours."
        error={atEmail}
      >
        <Input
          type="email"
          autoComplete="off"
          autoFocus
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </Field>
      <Field label="Your password" error={atPassword}>
        <Input
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </Field>
      {!atEmail && !atPassword && <FormError error={error} />}
      <Actions>
        <Button
          type="submit"
          variant="primary"
          loading={change.isPending}
          disabled={!email.trim() || !password}
        >
          Send the link
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </Actions>
    </SettingForm>
  );
}
