import { Download } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { api, refresh } from "@/api/client";
import { listed, plural } from "@/lib/format";
import { useMedia } from "@/lib/media";
import { qr, qrPath } from "@/lib/qr";
import { FormError } from "@/pages/auth/Frame";
import { useMe } from "@/shell/me";
import {
  Actions,
  Badge,
  Button,
  CopyButton,
  Field,
  Input,
  Notice,
  Setting,
  toastError,
} from "@/ui";
import { SettingForm } from "./SettingForm";

type Open = "on" | "off" | null;

/** Turns the code from an authenticator app on and off. */
export function TwoStepSetting({
  isOn,
  onUnsaved,
}: {
  isOn: boolean;
  /** Whether recovery codes are on screen that nobody can see again. */
  onUnsaved: (unsaved: boolean) => void;
}) {
  const { email, organizations, locked_organizations = [], recovery_codes_left: left } = useMe();
  const closed = locked_organizations.filter((o) => o.needs === "two_step").map((o) => o.name);
  const required = organizations.filter((o) => o.two_step_required).map((o) => o.name);
  const [open, setOpen] = useState<Open>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const start = api.useMutation("post", "/me/mfa", {
    onSuccess: () => setOpen("on"),
    onError: toastError,
  });
  return (
    <div>
      <Setting
        title={
          <span className="inline-flex items-center gap-2">
            Two-step sign-in {isOn && <Badge tone="good">On</Badge>}
          </span>
        }
        description={[
          "A code from an app on your phone, asked for after your password",
          closed.length &&
            `${listed(closed)} ${closed.length === 1 ? "opens" : "open"} only with it`,
          isOn &&
            !codes &&
            `You have ${plural(left, "recovery code")} left${left < 4 ? ". Turn it off and on again for new ones" : ""}`,
        ]
          .filter(Boolean)
          .join(". ")}
      >
        {!open && !codes && (
          <Button
            loading={start.isPending}
            onClick={() => (isOn ? setOpen("off") : start.mutate({}))}
          >
            {isOn ? "Turn off" : "Turn on"}
          </Button>
        )}
      </Setting>
      {open === "on" && start.data && (
        <TurnOn
          {...start.data}
          onClose={() => setOpen(null)}
          onDone={(codes) => {
            setCodes(codes);
            setOpen(null);
            onUnsaved(true);
          }}
        />
      )}
      {codes && (
        <div className="max-w-lg space-y-4 px-4 pt-1 pb-5 sm:px-5">
          <Notice tone="warn" title="Save these recovery codes now">
            They are shown only once. If you lose your phone, each of them lets you in one time.
          </Notice>
          <RecoveryCodes
            codes={codes}
            email={email}
            onDone={() => {
              setCodes(null);
              onUnsaved(false);
            }}
          />
        </div>
      )}
      {open === "off" && <TurnOff requiredBy={required} onClose={() => setOpen(null)} />}
    </div>
  );
}

function TurnOn({
  secret,
  uri,
  onClose,
  onDone,
}: {
  secret: string;
  uri: string;
  onClose: () => void;
  onDone: (codes: string[]) => void;
}) {
  const enable = api.useMutation("post", "/me/mfa/enable", {
    onSuccess: ({ codes }) => {
      onDone(codes);
      return refresh("/me");
    },
  });
  return (
    <div className="max-w-lg space-y-5 px-4 pt-1 pb-5 sm:px-5">
      <p className="text-body text-ink-2">
        Use an authenticator app, such as 1Password, Google Authenticator or Aegis.
      </p>
      <AppKey secret={secret} uri={uri} />
      <CodeForm
        label="Code that the app shows"
        hint="Turning it on signs you out on every other device."
        action="Turn on"
        error={enable.error}
        pending={enable.isPending}
        onSubmit={(code) => enable.mutate({ body: { code } })}
        onClose={onClose}
        digitsOnly
      />
    </div>
  );
}

/** What an authenticator app needs: to scan, to open on this phone, or to type. */
export function AppKey({ secret, uri }: { secret: string; uri: string }) {
  const isTouch = useMedia("(pointer: coarse)");
  // On the phone with the app there is nothing to scan, and the code would push the field away.
  const [isScanning, setScanning] = useState(false);
  const readable = secret.match(/.{1,4}/g)?.join(" ") ?? secret;
  return (
    <div className="flex flex-wrap items-start gap-x-6 gap-y-4">
      {isTouch && (
        <div className="flex w-full flex-wrap gap-2">
          <Button onClick={() => window.location.assign(uri)}>Open the app on this phone</Button>
          {!isScanning && (
            <Button variant="ghost" onClick={() => setScanning(true)}>
              Scan with another phone
            </Button>
          )}
        </div>
      )}
      {(!isTouch || isScanning) && <QrCode text={uri} />}
      <div className="min-w-44 flex-1">
        <p className="mb-1 text-ink-3 text-small">Or type this key into the app</p>
        <code className="mb-2 block select-all font-mono text-small leading-relaxed">
          {readable}
        </code>
        <CopyButton text={secret} size="xs" />
      </div>
    </div>
  );
}

function TurnOff({ requiredBy, onClose }: { requiredBy: string[]; onClose: () => void }) {
  const disable = api.useMutation("post", "/me/mfa/disable", {
    onSuccess: () => {
      onClose();
      return refresh("/me");
    },
  });
  return (
    <div className="px-4 pt-1 pb-5 sm:px-5">
      <CodeForm
        label="Code from your authenticator app"
        hint={`Or one of your recovery codes. ${
          requiredBy.length
            ? `${listed(requiredBy)} ${requiredBy.length === 1 ? "requires it and closes" : "require it and close"} for you until you turn it on again.`
            : "After this, your password alone signs you in."
        }`}
        action="Turn off"
        error={disable.error}
        pending={disable.isPending}
        onSubmit={(code) => disable.mutate({ body: { code } })}
        onClose={onClose}
      />
    </div>
  );
}

function CodeForm({
  label,
  hint,
  action,
  error,
  pending,
  digitsOnly = false,
  onSubmit,
  onClose,
}: {
  label: string;
  hint?: ReactNode;
  action: string;
  error: unknown;
  pending: boolean;
  digitsOnly?: boolean;
  onSubmit: (code: string) => void;
  onClose: () => void;
}) {
  const [code, setCode] = useState("");
  return (
    <SettingForm onSubmit={() => onSubmit(code.trim())}>
      <Field label={label} hint={hint}>
        <Input
          autoFocus
          autoComplete="one-time-code"
          inputMode={digitsOnly ? "numeric" : "text"}
          spellCheck={false}
          value={code}
          onChange={(e) =>
            setCode(digitsOnly ? e.target.value.replace(/\D/g, "").slice(0, 6) : e.target.value)
          }
          className="num"
        />
      </Field>
      <FormError error={error} />
      <Actions>
        <Button type="submit" variant="primary" loading={pending} disabled={code.trim().length < 6}>
          {action}
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </Actions>
    </SettingForm>
  );
}

function QrCode({ text }: { text: string }) {
  const { path, size } = useMemo(() => {
    const modules = qr(text);
    return { path: qrPath(modules), size: modules.length };
  }, [text]);
  // Always dark on light, because many apps cannot read the reverse. 4 is the quiet zone.
  return (
    <svg
      role="img"
      aria-label="QR code for your authenticator app"
      viewBox={`-4 -4 ${size + 8} ${size + 8}`}
      shapeRendering="crispEdges"
      className="size-48 shrink-0 rounded-sm border bg-white fill-black"
    >
      <path d={path} />
    </svg>
  );
}

export function RecoveryCodes({
  codes,
  email,
  onDone,
}: {
  codes: string[];
  email: string;
  onDone: () => void;
}) {
  const text = codes.join("\n");
  const save = () => {
    const about = `Recovery codes of ${email} for OpenAnnotate at ${window.location.host}\nEach works once.\n\n`;
    const url = URL.createObjectURL(new Blob([`${about}${text}\n`], { type: "text/plain" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "openannotate-recovery-codes.txt";
    link.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="space-y-4">
      <ul className="grid gap-x-8 gap-y-1.5 font-mono text-small sm:grid-cols-2">
        {codes.map((code) => (
          <li key={code} className="select-all">
            {code}
          </li>
        ))}
      </ul>
      <Actions>
        <Button icon={Download} size="sm" onClick={save}>
          Download
        </Button>
        <CopyButton text={text} />
        <Button variant="primary" size="sm" onClick={onDone}>
          I have saved them
        </Button>
      </Actions>
    </div>
  );
}
