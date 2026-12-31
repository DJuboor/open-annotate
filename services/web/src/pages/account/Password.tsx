import { useState } from "react";
import { ApiError, api, refresh } from "@/api/client";
import { FormError, fieldError } from "@/pages/auth/Frame";
import { useMe } from "@/shell/me";
import { Actions, Button, Field, Input, Setting, toast } from "@/ui";
import { SettingForm } from "./SettingForm";

export function PasswordSetting({ hasPassword }: { hasPassword: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <Setting
        title="Password"
        description={hasPassword ? undefined : "You have none yet and sign in with single sign-on"}
      >
        {!open && (
          <Button onClick={() => setOpen(true)}>
            {hasPassword ? "Change password" : "Set a password"}
          </Button>
        )}
      </Setting>
      {open && (
        <div className="px-4 pt-1 pb-5 sm:px-5">
          <PasswordForm hasPassword={hasPassword} onClose={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}

function PasswordForm({ hasPassword, onClose }: { hasPassword: boolean; onClose: () => void }) {
  const { email } = useMe();
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const change = api.useMutation("post", "/me/password", {
    onSuccess: () => {
      toast("Password changed. Other browsers were signed out");
      onClose();
      return refresh("/me", "/me/sessions");
    },
  });
  const error: unknown = change.error;
  const isWrong = error instanceof ApiError && error.code === "wrong_password";
  return (
    <SettingForm
      onSubmit={() =>
        change.mutate({ body: { new: password, current: hasPassword ? current : null } })
      }
    >
      <input type="text" name="username" autoComplete="username" value={email} readOnly hidden />
      {hasPassword && (
        <Field label="Current password" error={isWrong ? "This is not your password" : undefined}>
          <Input
            type="password"
            autoComplete="current-password"
            autoFocus
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
          />
        </Field>
      )}
      <Field
        label="New password"
        hint="At least 10 characters. Other browsers will be signed out."
        error={fieldError(error, "new")}
      >
        <Input
          type="password"
          autoComplete="new-password"
          autoFocus={!hasPassword}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </Field>
      {!isWrong && <FormError error={error} />}
      <Actions>
        <Button
          type="submit"
          variant="primary"
          loading={change.isPending}
          disabled={!password || (hasPassword && !current)}
        >
          {hasPassword ? "Change password" : "Set password"}
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </Actions>
    </SettingForm>
  );
}
