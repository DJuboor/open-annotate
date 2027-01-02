import { useState } from "react";
import { type ApiError, api, type Schemas } from "@/api/client";
import { useOrg } from "@/shell/me";
import { Button, chooseFiles, Field, FileDrop, Input, Textarea } from "@/ui";
import { FIND, issuerFrom, type Vendor } from "./vendors";

type Connection = Schemas["SsoOut"];

export interface Values {
  name: string;
  domains: string;
  role: string;
  issuer: string;
  clientId: string;
  secret: string;
  entityId: string;
  ssoUrl: string;
  certificate: string;
}

export function valuesOf(c: Connection, vendor: Vendor): Values {
  const oidc = c.config.protocol === "saml" ? null : c.config;
  const saml = c.config.protocol === "saml" ? c.config : null;
  return {
    name: c.name,
    domains: c.domains.join(", "),
    role: c.default_role ?? "",
    issuer: oidc?.issuer ?? (vendor === "google" ? "https://accounts.google.com" : ""),
    clientId: oidc?.client_id ?? "",
    secret: "",
    entityId: saml?.entity_id ?? "",
    ssoUrl: saml?.sso_url ?? "",
    certificate: saml?.certificate ?? "",
  };
}

/** What the provider shows, to be entered here: three values, or its metadata. */
export function ProviderFields({
  connection,
  vendor,
  values,
  set,
  problem,
}: {
  connection: Connection;
  vendor: Vendor;
  values: Values;
  set: (part: Partial<Values>) => void;
  problem: ApiError | null;
}) {
  const find = FIND[vendor];
  const wrong = (code: string, field: string) =>
    problem?.code === code
      ? problem.message
      : problem?.fields.find((f) => f.path.endsWith(field))?.message;
  const plain = { spellCheck: false, autoComplete: "off" };
  if (connection.config.protocol !== "saml") {
    return (
      <>
        <Field label="Issuer" hint={find.issuer} error={wrong("bad_issuer", "issuer")}>
          <Input
            {...plain}
            value={values.issuer}
            onChange={(e) => set({ issuer: e.target.value })}
            onBlur={() => {
              const issuer = issuerFrom(values.issuer);
              if (issuer !== values.issuer) set({ issuer });
            }}
          />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Client ID" hint={find.clientId} error={wrong("", "client_id")}>
            <Input
              {...plain}
              value={values.clientId}
              onChange={(e) => set({ clientId: e.target.value })}
            />
          </Field>
          <Field
            label="Client secret"
            hint={find.secret}
            error={wrong("secret_needed", "client_secret")}
          >
            <Input
              type="password"
              autoComplete="new-password"
              value={values.secret}
              placeholder={connection.has_secret ? "Stored. Enter a new one to replace it" : ""}
              onChange={(e) => set({ secret: e.target.value })}
            />
          </Field>
        </div>
      </>
    );
  }
  return (
    <>
      <Metadata hint={find.metadata} onRead={set} />
      <Field label="Entity ID" hint={find.entityId} error={wrong("", "entity_id")}>
        <Input
          {...plain}
          value={values.entityId}
          onChange={(e) => set({ entityId: e.target.value })}
        />
      </Field>
      <Field label="Sign-in address" hint={find.ssoUrl} error={wrong("", "sso_url")}>
        <Input {...plain} value={values.ssoUrl} onChange={(e) => set({ ssoUrl: e.target.value })} />
      </Field>
      <Field
        label="Certificate"
        hint={find.certificate}
        error={wrong("bad_certificate", "certificate")}
      >
        <Textarea
          {...plain}
          rows={3}
          className="max-h-40! overflow-auto! font-mono text-caption"
          value={values.certificate}
          placeholder="-----BEGIN CERTIFICATE-----"
          onChange={(e) => set({ certificate: e.target.value })}
        />
      </Field>
    </>
  );
}

/** Fills in the three fields below from the document that providers publish about themselves. */
function Metadata({ hint, onRead }: { hint: string; onRead: (part: Partial<Values>) => void }) {
  const org = useOrg();
  const [text, setText] = useState("");
  const read = api.useMutation("post", "/orgs/{org_id}/sso/metadata", {
    onSuccess: (found) => {
      setText("");
      onRead({
        entityId: found.entity_id ?? "",
        ssoUrl: found.sso_url ?? "",
        certificate: found.certificate ?? "",
      });
    },
  });
  const send = (value: string) => {
    const typed = value.trim();
    const body = /^https?:\/\/\S+$/.test(typed) ? { url: typed } : { document: typed };
    read.mutate({ params: { path: { org_id: org.id } }, body });
  };
  return (
    <FileDrop
      hint="Drop the metadata file"
      onFiles={async ([found]) => found && send(await found.file.text())}
    >
      <Field
        label="Metadata of the provider"
        optional
        error={read.error?.message}
        hint={hint}
        note={read.isSuccess ? "Read. Save the three fields below." : undefined}
      >
        <div className="flex gap-2">
          <Input
            value={text}
            spellCheck={false}
            placeholder="Its address, or the XML"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || !text.trim()) return;
              e.preventDefault();
              send(text);
            }}
          />
          <Button onClick={() => send(text)} disabled={!text.trim()} loading={read.isPending}>
            Read
          </Button>
          <Button
            onClick={async () => {
              const [found] = await chooseFiles({ accept: ".xml,text/xml,application/xml" });
              if (found) send(await found.file.text());
            }}
          >
            Upload file
          </Button>
        </div>
      </Field>
    </FileDrop>
  );
}
