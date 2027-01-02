import { api, type Schemas } from "@/api/client";
import { useOrg } from "@/shell/me";
import { Checkbox, Combobox, Field, Input } from "@/ui";

export type WebhookValues = Pick<Schemas["WebhookIn"], "url" | "events"> & {
  project_id: string | null;
};

const EVERYTHING = "all";

/** Where a webhook sends to, about what and for which projects. */
export function WebhookFields({
  values,
  onChange,
  urlError,
}: {
  values: WebhookValues;
  onChange: (values: WebhookValues) => void;
  urlError?: string;
}) {
  const org = useOrg();
  const { data: types = [] } = api.useQuery("get", "/webhook-events");
  const { data: projects = [] } = api.useQuery("get", "/orgs/{org_id}/projects", {
    params: { path: { org_id: org.id } },
  });
  const isWrongProject = !!values.project_id && !projects.some((p) => p.id === values.project_id);
  return (
    <div className="space-y-5">
      <Field label="Address" error={urlError} hint="It gets a POST request with JSON.">
        <Input
          type="url"
          required
          value={values.url}
          spellCheck={false}
          placeholder="https://example.com/hooks/openannotate"
          onChange={(e) => onChange({ ...values, url: e.target.value })}
        />
      </Field>
      <fieldset className="@container">
        <legend className="mb-2.5 font-[560] text-small">Send a message when</legend>
        <div className="grid gap-x-6 gap-y-2.5 @lg:grid-cols-2">
          {types.map((t) => (
            <Checkbox
              key={t.name}
              checked={values.events.includes(t.name)}
              note={<code className="font-mono text-caption">{t.name}</code>}
              onChange={(on) =>
                onChange({
                  ...values,
                  events: on
                    ? [...values.events, t.name]
                    : values.events.filter((e) => e !== t.name),
                })
              }
            >
              {t.description}
            </Checkbox>
          ))}
        </div>
      </fieldset>
      <Field label="Projects">
        <Combobox
          value={values.project_id ?? EVERYTHING}
          onChange={(id) => onChange({ ...values, project_id: id === EVERYTHING ? null : id })}
          options={[
            { value: EVERYTHING, text: "All projects, also new ones" },
            ...projects.map((p) => ({ value: p.id, text: p.name })),
            ...(isWrongProject ? [{ value: values.project_id!, text: "An archived project" }] : []),
          ]}
        />
      </Field>
    </div>
  );
}
