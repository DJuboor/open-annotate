/** What a connection to a bucket consists of: where it is, how we get in, and how files travel. */
import { type ReactNode, useState } from "react";
import { ApiError, api, refresh, type Schemas } from "@/api/client";
import { useOrg } from "@/shell/me";
import { Code, Field, Input, Switch, Textarea } from "@/ui";
import { Guide, Steps } from "../parts";
import {
  azureGrant,
  gcsGrant,
  placeIn,
  STORES,
  type Store,
  s3Policy,
  serviceAccountIn,
} from "./access";

export type Connection = Schemas["StorageOut"];
type StorageIn = Schemas["StorageIn"];

/** The server knows three providers; people look for the name of their store. */
export const storeOf = (b: Connection): Store =>
  b.provider === "s3" ? (b.endpoint_url ? "compatible" : "s3") : (b.provider as Store);

const NO_SECRETS = { keyId: "", secret: "", json: "", account: "", sas: "", accountKey: "" };
const EMPTY = {
  ...NO_SECRETS,
  name: "",
  bucket: "",
  prefix: "",
  region: "",
  endpoint: "",
  proxy: false,
};
type Values = typeof EMPTY;

const valuesOf = (b?: Connection): Values =>
  b
    ? {
        ...EMPTY,
        name: b.name,
        bucket: b.bucket,
        prefix: b.prefix,
        region: b.region ?? "",
        endpoint: b.endpoint_url ?? "",
        proxy: b.proxy,
      }
    : EMPTY;

function credentialsOf(store: Store, v: Values): StorageIn["credentials"] {
  if (store === "gcs") return v.json.trim() ? { service_account_key: v.json } : null;
  if (store === "azure") {
    if (!v.account && !v.sas && !v.accountKey) return null;
    return {
      account_name: v.account.trim(),
      account_key: v.accountKey.trim() || null,
      sas_token: v.accountKey.trim() ? null : v.sas.trim() || null,
    };
  }
  if (!v.keyId && !v.secret) return null;
  return { access_key_id: v.keyId.trim(), secret_access_key: v.secret.trim() };
}

function bodyOf(store: Store, v: Values): StorageIn {
  const isS3 = store === "s3" || store === "compatible";
  const hasEndpoint = store === "compatible" || store === "azure";
  return {
    name: v.name.trim() || v.bucket.trim(),
    provider: store === "compatible" ? "s3" : store,
    bucket: v.bucket.trim(),
    prefix: v.prefix.trim(),
    region: isS3 && v.region.trim() ? v.region.trim() : null,
    endpoint_url: hasEndpoint && v.endpoint.trim() ? v.endpoint.trim() : null,
    proxy: v.proxy,
    credentials: credentialsOf(store, v),
  };
}

const AT_PLACE = ["name", "bucket", "prefix", "region", "endpoint_url"];
const AT_ACCESS = ["access_key_id", "secret_access_key", "service_account_key", "account_name"];

function wrongIn(error: unknown, field: string): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  if (error.code === "bad_endpoint" && field === "endpoint_url") {
    return error.message.replace(/^endpoint_url: /, "");
  }
  return error.fields.find((f) => f.path.endsWith(field))?.message;
}

/** Whether the server refused where the bucket is, and not how we get in. */
export const isPlaceWrong = (error: unknown): boolean =>
  AT_PLACE.some((field) => wrongIn(error, field));

type BucketForm = ReturnType<typeof useBucketForm>;

export function useBucketForm(connection?: Connection) {
  const org = useOrg();
  const [store, setStore] = useState<Store>(connection ? storeOf(connection) : "s3");
  const [values, setValues] = useState(() => valuesOf(connection));
  const [changed, setChanged] = useState(false);
  const [saves, setSaves] = useState(0);

  const saved = async () => {
    setChanged(false);
    setSaves((n) => n + 1);
    setValues((v) => ({ ...v, ...NO_SECRETS })); // they do not stay in the page
    await refresh("/orgs/{org_id}/storage");
  };
  const create = api.useMutation("post", "/orgs/{org_id}/storage", { onSuccess: saved });
  const update = api.useMutation("put", "/storage/{storage_connection_id}", { onSuccess: saved });
  const place = api.useMutation("post", "/orgs/{org_id}/storage/place");
  const { error: refused, isPending } = connection ? update : create;
  const error = place.error ?? refused;
  const wrong = (field: string) => wrongIn(error, field);

  const set = (part: Partial<Values>) => {
    setChanged(true);
    setValues((v) => ({ ...v, ...part }));
  };
  return {
    connection,
    store,
    setStore: (to: Store) => {
      setStore(to);
      update.reset();
      create.reset();
      place.reset();
    },
    values,
    set,
    text: (name: keyof Values) => ({
      value: String(values[name]),
      onChange: (e: { target: { value: string } }) => set({ [name]: e.target.value }),
      spellCheck: false,
      autoComplete: "off",
    }),
    changed,
    /** Asks the server whether a bucket can be there, before anybody makes a key for it. */
    checkPlace: () => {
      update.reset();
      create.reset();
      const body = bodyOf(store, { ...values, ...NO_SECRETS });
      return place.mutateAsync({ params: { path: { org_id: org.id } }, body });
    },
    isChecking: place.isPending,
    discard: () => {
      update.reset();
      place.reset();
      setValues(valuesOf(connection));
      setChanged(false);
    },
    /** How often it was saved. Each time the connection is checked again. */
    saves,
    save: (more: Partial<Values> = {}): Promise<Connection> => {
      setValues((v) => ({ ...v, ...more }));
      const body = bodyOf(store, { ...values, ...more });
      return connection
        ? update.mutateAsync({ params: { path: { storage_connection_id: connection.id } }, body })
        : create.mutateAsync({ params: { path: { org_id: org.id } }, body });
    },
    isPending,
    wrong,
    /** What is wrong at none of the fields. */
    elsewhere: error && ![...AT_PLACE, ...AT_ACCESS].some(wrong) ? error.message : null,
    hasPlace:
      !!values.bucket.trim() &&
      (store !== "s3" || !!values.region.trim()) &&
      (store !== "compatible" || !!values.endpoint.trim()),
  };
}

export function PlaceFields({ form }: { form: BucketForm }) {
  const { store, text, wrong, values } = form;
  const isS3 = store === "s3" || store === "compatible";
  return (
    <div className="grid gap-5 sm:grid-cols-2">
      {store === "compatible" && (
        <Field
          label="Endpoint"
          hint="The address of the store, for example of MinIO, Cloudflare R2 or Ceph."
          error={wrong("endpoint_url")}
          className="sm:col-span-2"
        >
          <Input {...text("endpoint")} required placeholder="https://minio.example.com" />
        </Field>
      )}
      <Field label={STORES[store].place} error={wrong("bucket")}>
        <Input
          {...text("bucket")}
          required
          placeholder="my-photos"
          onBlur={() => {
            const place = placeIn(values.bucket);
            if (place.bucket !== values.bucket) form.set(place);
          }}
        />
      </Field>
      <Field
        label="Folder"
        optional
        error={wrong("prefix")}
        hint="Then nothing outside of it can be read."
      >
        <Input {...text("prefix")} placeholder="train/2026" />
      </Field>
      {isS3 && (
        <Field label="Region" optional={store === "compatible"} error={wrong("region")}>
          <Input {...text("region")} required={store === "s3"} placeholder="us-east-1" />
        </Field>
      )}
      <Field label="Name" optional error={wrong("name")} hint="What people here call it.">
        <Input {...text("name")} placeholder={values.bucket || "Street photos"} />
      </Field>
    </div>
  );
}

/** What to do in the store. It is folded away for a bucket that is connected already. */
function How({ connection, children }: { connection?: Connection; children: ReactNode }) {
  return connection?.has_credentials ? (
    <Guide title="How to make a new key" open={false}>
      {children}
    </Guide>
  ) : (
    children
  );
}

export function AccessFields({ form }: { form: BucketForm }) {
  const { store, text, wrong, values, connection } = form;
  const stored = connection?.has_credentials ? "Stored. Enter a new one to replace it" : undefined;
  if (store === "gcs") {
    return (
      <div className="space-y-5">
        <How connection={connection}>
          <Steps>
            <li>
              In the Google Cloud console, open IAM &amp; Admin, then Service Accounts, and create
              one. Under Keys, choose Add key, then Create new key, then JSON.
            </li>
            <li>Paste the whole file here. It is stored encrypted and never shown again.</li>
          </Steps>
        </How>
        <Field label="Key file" error={wrong("service_account_key")}>
          <Textarea
            {...text("json")}
            rows={4}
            className="font-mono text-caption"
            placeholder={stored ?? '{ "type": "service_account", … }'}
          />
        </Field>
        <How connection={connection}>
          <Steps start={3}>
            <li>
              Let the account read this bucket. This gives it the role Storage Object Viewer:
              <Code className="mt-2">
                {gcsGrant(values.bucket.trim(), serviceAccountIn(values.json))}
              </Code>
            </li>
          </Steps>
        </How>
      </div>
    );
  }
  if (store === "azure") {
    return (
      <div className="space-y-5">
        <Field label="Storage account" error={wrong("account_name")} className="sm:max-w-sm">
          <Input {...text("account")} placeholder={stored ?? "mystorageaccount"} />
        </Field>
        <How connection={connection}>
          <Steps>
            <li>
              Create a SAS token that can only list and read this container. Files then pass through
              this server:
              <Code className="mt-2">
                {azureGrant(values.account.trim(), values.bucket.trim())}
              </Code>
              Or take an account key, under Security + networking, then Access keys. It allows
              everything in the storage account, but browsers can load files directly.
            </li>
            <li>Enter one of the two. It is stored encrypted and never shown again.</li>
          </Steps>
        </How>
        <div className="grid gap-5 sm:grid-cols-2">
          <Field label="SAS token">
            <Input
              {...text("sas")}
              type="password"
              autoComplete="new-password"
              placeholder={stored}
              disabled={!!values.accountKey}
            />
          </Field>
          <Field label="Account key" optional>
            <Input
              {...text("accountKey")}
              type="password"
              autoComplete="new-password"
              disabled={!!values.sas}
            />
          </Field>
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-5">
      <How connection={connection}>
        <Steps>
          <li>
            {store === "s3"
              ? "In the AWS console, open IAM, then Policies, then Create policy, then JSON, and paste this. It allows listing and reading, nothing else."
              : "In your store, create a user with this policy. It allows listing and reading, nothing else."}
            <Code className="mt-2">{s3Policy(values.bucket.trim(), values.prefix)}</Code>
          </li>
          <li>
            {store === "s3"
              ? "Create a user without console access, attach the policy, and create an access key for it under Security credentials."
              : "Create an access key for this user."}
          </li>
          <li>Enter the key here. It is stored encrypted and never shown again.</li>
        </Steps>
      </How>
      <div className="grid gap-5 sm:grid-cols-2">
        <Field label="Access key ID" error={wrong("access_key_id")}>
          <Input {...text("keyId")} placeholder={stored} />
        </Field>
        <Field label="Secret access key" error={wrong("secret_access_key")}>
          <Input
            {...text("secret")}
            type="password"
            autoComplete="new-password"
            placeholder={stored}
          />
        </Field>
      </div>
    </div>
  );
}

export function ProxySwitch({ form }: { form: BucketForm }) {
  return (
    <div className="flex items-start gap-3">
      <Switch
        aria-label="Send files through this server"
        checked={form.values.proxy}
        onChange={(proxy) => form.set({ proxy })}
      />
      <div className="text-body">
        Send files through this server
        <p className="max-w-[62ch] text-pretty text-ink-3 text-small">
          Browsers normally load files straight from the bucket, which is faster. Turn this on when
          they cannot, for example because the store is inside your network.
        </p>
      </div>
    </div>
  );
}

export function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-12 space-y-5 first:mt-0">
      <h2 className="font-[620] text-heading">{title}</h2>
      {children}
    </section>
  );
}
