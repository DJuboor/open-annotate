import { KeyRound, Plus } from "lucide-react";
import { useState } from "react";
import { api, refresh, type Schemas } from "@/api/client";
import { listed, plural } from "@/lib/format";
import { useCan, useOrg } from "@/shell/me";
import {
  Ago,
  Button,
  confirm,
  DataTable,
  Empty,
  LoadError,
  RowActions,
  Tooltip,
  toastError,
} from "@/ui";
import { ChangeKey } from "./keys/ChangeKey";
import { endOf, isEnding, isOver, isPersonal } from "./keys/life";
import { NewKey } from "./keys/NewKey";
import { SettingsPage } from "./parts";
import { useRoles } from "./rights";

type Key = Schemas["ApiKeyOut"];

export default function ApiKeys() {
  const org = useOrg();
  const { nameOf } = useRoles();
  const manages = useCan("keys.manage");
  const [adding, setAdding] = useState(false);
  const [changing, setChanging] = useState<Key | null>(null);
  const params = { path: { org_id: org.id } };
  const { data, error, refetch, isPending } = api.useQuery("get", "/orgs/{org_id}/api-keys", {
    params,
  });
  const { data: projects = [] } = api.useQuery("get", "/orgs/{org_id}/projects", { params });
  const revoke = api.useMutation("delete", "/api-keys/{api_key_id}", {
    onSuccess: () => refresh("/orgs/{org_id}/api-keys", "/orgs/{org_id}/members"),
    onError: toastError,
  });

  async function askToRevoke(key: Key) {
    const yes = await confirm({
      title: `Revoke ${key.name}?`,
      body: `Programs that use this key stop working at once.${key.last_used_at ? "" : " Nothing has used it yet."} It cannot be brought back; you would create a new one.`,
      action: "Revoke key",
      danger: true,
    });
    if (yes) revoke.mutate({ params: { path: { api_key_id: key.id } } });
  }

  const add = (
    <Button variant="primary" icon={Plus} onClick={() => setAdding(true)}>
      New API key
    </Button>
  );
  const count = data?.length ?? 0;
  const working = data?.filter((k) => !isOver(k)) ?? [];
  return (
    <SettingsPage
      title="API keys"
      state={
        count > 0 &&
        (working.length
          ? `${plural(working.length, "program")} can work here without a person. A key keeps working when whoever made it leaves, unless it is revoked with them.${working.some(isPersonal) ? " Personal keys end with the person." : ""}`
          : "All of them have expired, so no program can work here without a person.")
      }
      actions={count > 0 && add}
    >
      {error && !data ? (
        <LoadError error={error} retry={refetch} />
      ) : (
        <DataTable
          label="API keys"
          className="-mx-3"
          rows={data ?? []}
          rowKey={(k) => k.id}
          loading={isPending}
          rowHeight={60}
          empty={
            <Empty icon={KeyRound} title="No API keys yet" action={add}>
              A program needs one to import data, start projects or fetch labels. It gets a role of
              its own, as a person does.
            </Empty>
          }
          columns={[
            {
              id: "name",
              header: "Name",
              width: "minmax(12rem,2fr)",
              cell: (k) => (
                <span className="min-w-0 truncate">
                  <span className="font-[600]" title={k.name}>
                    {k.name}
                  </span>
                  <span className="block truncate font-mono text-caption text-ink-3 max-md:hidden">
                    {k.prefix}…
                  </span>
                </span>
              ),
            },
            {
              id: "role",
              header: "Acts as",
              width: "minmax(9rem,1.2fr)",
              phone: "bare",
              cell: (k) => {
                const personal = isPersonal(k);
                const names = k.project_ids.map(
                  (id) => projects.find((p) => p.id === id)?.name ?? "An archived project",
                );
                return (
                  <span className="min-w-0 truncate" title={personal ? k.acts_as.email : ""}>
                    {personal ? `${k.acts_as.name}, ${nameOf(k.role)}` : nameOf(k.role)}
                    {!personal && names.length > 0 && (
                      <Tooltip content={listed(names)}>
                        <span className="text-ink-3">
                          {" "}
                          in {names.length === 1 ? names[0] : plural(names.length, "project")}
                        </span>
                      </Tooltip>
                    )}
                  </span>
                );
              },
            },
            {
              id: "used",
              header: "Last used",
              width: "7rem",
              cell: (k) => <Ago value={k.last_used_at} />,
            },
            {
              id: "expires",
              header: "End",
              width: "10rem",
              phone: "bare",
              cell: (k) => (
                <span
                  className={
                    isOver(k)
                      ? "text-bad"
                      : isEnding(k)
                        ? "text-warn"
                        : k.expires_at
                          ? undefined
                          : "text-ink-3"
                  }
                >
                  {endOf(k)}
                </span>
              ),
            },
            {
              id: "created",
              header: "Made",
              width: "minmax(7rem,1fr)",
              cell: (k) => (
                <span className="min-w-0 truncate">
                  <Ago value={k.created_at} />
                  {k.created_by && (
                    <span
                      className="text-ink-3 md:block md:truncate md:text-caption"
                      title={k.created_by.email}
                    >
                      {" "}
                      by {k.created_by.name}
                    </span>
                  )}
                </span>
              ),
            },
            {
              id: "actions",
              header: "",
              width: "10rem",
              align: "right",
              phone: "aside",
              cell: (k) => (
                <RowActions>
                  {manages && !isPersonal(k) && (
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Change ${k.name}`}
                      onClick={() => setChanging(k)}
                    >
                      Change
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Revoke ${k.name}`}
                    onClick={() => askToRevoke(k)}
                  >
                    Revoke
                  </Button>
                </RowActions>
              ),
            },
          ]}
        />
      )}
      {adding && <NewKey onClose={() => setAdding(false)} />}
      {changing && <ChangeKey apiKey={changing} onClose={() => setChanging(null)} />}
    </SettingsPage>
  );
}
