import { CircleCheck } from "lucide-react";
import { useState } from "react";
import { api, refresh, type Schemas } from "@/api/client";
import { date } from "@/lib/format";
import { useOrg } from "@/shell/me";
import {
  Ago,
  Button,
  Code,
  CopyField,
  Dialog,
  Field,
  Input,
  Notice,
  Segmented,
  Select,
  Spinner,
} from "@/ui";
import { useRoles } from "../rights";
import { KeyRights, useOpensAll } from "./KeyRights";

type Key = Schemas["ApiKeyOut"];

const LIVES = {
  "30": "30 days",
  "90": "90 days",
  "365": "1 year",
  day: "On a day you choose",
  never: "Never",
};
type Life = keyof typeof LIVES;

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);

/** The end of a day that was chosen, where the person is. */
const endOfDay = (day: string) => new Date(`${day}T23:59:59`);

export function NewKey({ onClose }: { onClose: () => void }) {
  const org = useOrg();
  const { canGive } = useRoles();
  const [name, setName] = useState("");
  const [chosen, setRole] = useState<string | null>(null);
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [life, setLife] = useState<Life>("365");
  const [day, setDay] = useState("");
  const create = api.useMutation("post", "/orgs/{org_id}/api-keys", {
    onSuccess: () => refresh("/orgs/{org_id}/api-keys", "/orgs/{org_id}/members"),
  });
  const role = chosen ?? (canGive("manager") ? "manager" : "annotator");
  const opensAll = useOpensAll(role);
  const ends = life === "never" ? null : life === "day" ? day && endOfDay(day) : inDays(+life);
  const isPast = ends instanceof Date && ends < new Date();

  if (create.data?.key) return <NewSecret apiKey={create.data} onClose={onClose} />;
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="New API key"
      onSubmit={() =>
        create.mutate({
          params: { path: { org_id: org.id } },
          body: {
            name: name.trim(),
            role,
            project_ids: opensAll ? [] : projectIds,
            expires_at: ends ? ends.toISOString() : null,
          },
        })
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            type="submit"
            variant="primary"
            disabled={!name.trim() || ends === "" || isPast}
            loading={create.isPending}
          >
            Create key
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <Field label="Name" hint="What will use it, so you know later which one to revoke.">
          <Input
            autoFocus
            value={name}
            maxLength={200}
            placeholder="Nightly export"
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <KeyRights
          role={role}
          setRole={setRole}
          projectIds={projectIds}
          setProjectIds={setProjectIds}
        />
        <Field
          label="Expires"
          error={isPast ? "Choose a day that is not over" : null}
          hint={
            ends
              ? `It stops working on ${date(ends)}.`
              : life === "never"
                ? "Revoke it when nothing uses it any more."
                : undefined
          }
        >
          <Select
            value={life}
            onChange={setLife}
            options={Object.entries(LIVES).map(([value, label]) => ({
              value: value as Life,
              label: Number(value) ? `After ${label}` : label,
            }))}
          />
        </Field>
        {life === "day" && (
          <Field label="Last day">
            <Input type="date" value={day} onChange={(e) => setDay(e.target.value)} />
          </Field>
        )}
        {create.error && <Notice tone="bad">{create.error.message}</Notice>}
      </div>
    </Dialog>
  );
}

type Way = "curl" | "python";

/** The key, this once, with something to try it with that works as it is. */
function NewSecret({ apiKey, onClose }: { apiKey: Key; onClose: () => void }) {
  const [way, setWay] = useState<Way>("curl");
  const [copied, setCopied] = useState(false);
  const at = window.location.origin;
  const code: Record<Way, string> = {
    curl: `curl -H "Authorization: Bearer ${apiKey.key}" \\\n  ${at}/api/v1/me`,
    python: `import openannotate as oa\n\nclient = oa.Client("${at}", "${apiKey.key}")\nfor project in client.projects.list():\n    print(project.name)`,
  };
  return (
    <Dialog
      open
      size="lg"
      stays={!copied}
      onOpenChange={(open) => !open && onClose()}
      title="Copy the key now"
      description={`${apiKey.name} is ready. Its key is shown only this once: keep it where you keep passwords.`}
      footer={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="space-y-6">
        <CopyField value={apiKey.key!} label="Copy key" onCopied={() => setCopied(true)} />
        <section>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-[600] text-body">Try it</h3>
            <Segmented
              aria-label="Language"
              value={way}
              onChange={setWay}
              options={[
                { value: "curl", label: "Terminal" },
                { value: "python", label: "Python" },
              ]}
            />
          </div>
          <Code>{code[way]}</Code>
          <FirstUse apiKey={apiKey} />
          <p className="mt-3 text-ink-3 text-small">
            {way === "python" && "Install it with pip install openannotate-sdk. "}
            Every route is described at{" "}
            <a
              className="text-accent-ink underline"
              href="/api/docs"
              target="_blank"
              rel="noreferrer"
            >
              /api/docs
            </a>
            .
          </p>
        </section>
      </div>
    </Dialog>
  );
}

/** Says when the first request with the key arrived. */
function FirstUse({ apiKey }: { apiKey: Key }) {
  const org = useOrg();
  const { data } = api.useQuery(
    "get",
    "/orgs/{org_id}/api-keys",
    { params: { path: { org_id: org.id } } },
    { refetchInterval: 3000 },
  );
  const usedAt = data?.find((k) => k.id === apiKey.id)?.last_used_at;
  return (
    <p role="status" className="mt-3 flex items-center gap-2 text-small">
      {usedAt ? (
        <>
          <CircleCheck className="size-4 text-good" aria-hidden />
          <span>
            It works. First used <Ago value={usedAt} />.
          </span>
        </>
      ) : (
        <>
          <Spinner className="size-3.5 text-ink-3" />
          <span className="text-ink-2">Waiting for its first request</span>
        </>
      )}
    </p>
  );
}
