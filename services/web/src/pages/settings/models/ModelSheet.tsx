/** Connecting a model, and everything about one that is connected. */
import { Check, ChevronRight, ExternalLink, RotateCw } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { ApiError, api, http, refresh, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { ended } from "@/pages/projects/models/words";
import { useOrg } from "@/shell/me";
import {
  Ago,
  Button,
  confirm,
  Field,
  Input,
  messageOf,
  Notice,
  Sheet,
  Spinner,
  Textarea,
  TextButton,
  toastError,
} from "@/ui";
import { Guide } from "../parts";
import { GROUPS, hostOf, type Preset, presetOf, READ_ON, rate } from "./presets";
import { TryIt, tookFor } from "./TryIt";
import { abilities, destination, downloads, isStarting, runsOn, sentence, starting } from "./words";

type Model = Schemas["ModelOut"];

export function ModelSheet({
  model,
  models,
  begin,
  groups = GROUPS,
  onOpen,
  onClose,
}: {
  /** The one that is open. Without it, a new one is connected. */
  model?: Model;
  models: Model[];
  /** What a new one is, when that is known already. */
  begin?: Preset;
  /** What there is to choose from, where only some of them help. */
  groups?: typeof GROUPS;
  onOpen: (id: string) => void;
  onClose: () => void;
}) {
  const [preset, setPreset] = useState<Preset | null>(begin ?? null);
  const [isChanged, setChanged] = useState(false);
  const close = async () => {
    const leave =
      !isChanged ||
      (await confirm({ title: "Leave without saving?", action: "Leave", danger: true }));
    if (leave) onClose();
  };
  return (
    <Sheet
      open
      onOpenChange={(open) => !open && void close()}
      title={model?.name ?? preset?.title ?? "Connect a model"}
      className="w-[min(34rem,calc(100vw-1.25rem))] max-sm:w-full"
    >
      {model ? (
        <Connected model={model} onClose={onClose} onChanged={setChanged} />
      ) : preset ? (
        <ModelForm
          preset={preset}
          taken={models.map((m) => m.name)}
          onBack={() => setPreset(null)}
          onSaved={(saved) => {
            setChanged(false);
            onOpen(saved.id);
          }}
          onChanged={setChanged}
        />
      ) : (
        <Choice groups={groups} onChoose={setPreset} />
      )}
    </Sheet>
  );
}

function Choice({
  groups,
  onChoose,
}: {
  groups: typeof GROUPS;
  onChoose: (preset: Preset) => void;
}) {
  return groups.map((group) => (
    <section key={group.title} className="mt-8 first:mt-0">
      <h3 className="font-[600] text-body">{group.title}</h3>
      <p className="mt-0.5 mb-2 text-pretty text-ink-2 text-small">{group.about}</p>
      <ul className="-mx-2">
        {group.presets.map((p) => (
          <li key={p.id}>
            <button
              type="button"
              onClick={() => onChoose(p)}
              className="group flex w-full items-center gap-3 rounded-sm px-2 py-2.5 text-left transition-colors hover:bg-hover active:bg-pressed"
            >
              <span className="min-w-0 flex-1">
                <span className="block font-medium text-body">{p.title}</span>
                <span className="block text-ink-3 text-small">{p.about}</span>
              </span>
              {p.price !== null && (
                <span className="num shrink-0 text-ink-3 text-small">
                  {rate(p.price)} per million
                </span>
              )}
              <ChevronRight className="size-4 shrink-0 text-ink-4" aria-hidden />
            </button>
          </li>
        ))}
      </ul>
      {group.presets.some((p) => p.price !== null) && (
        <p className="mt-1 text-caption text-ink-3">
          Prices for a million tokens that the model reads, which is roughly 3,000 short messages
          with a few questions. Read on {READ_ON}.
        </p>
      )}
    </section>
  ));
}

// --- What a check found ------------------------------------------------------------------

function Connected({
  model,
  onClose,
  onChanged,
}: {
  model: Model;
  onClose: () => void;
  onChanged: (isChanged: boolean) => void;
}) {
  const check = api.useMutation("post", "/models/{model_connection_id}/check", {
    onSettled: () => refresh("/orgs/{org_id}/models", "/projects/{project_id}/models"),
    onError: toastError,
  });
  const run = () => check.mutate({ params: { path: { model_connection_id: model.id } } });
  // Somebody who just saved a connection wants to know whether it works.
  const asked = useRef(false);
  const never = !model.checked_at;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for each saved version
  useEffect(() => {
    if (never && !asked.current) {
      asked.current = true;
      run();
    } else if (!never) asked.current = false;
  }, [never]);

  const disconnect = async () => {
    const yes = await confirm(
      model.trained_here
        ? {
            title: `Delete ${model.name}?`,
            body: `It was trained here. ${model.server_id ? "Its files are deleted from the model server, and it" : "It"} cannot be brought back. ${model.server_id ? "" : "Its files stay on the model server, which is not connected. "}Labels it suggested stay.`,
            action: "Delete model",
            danger: true,
          }
        : {
            title: `Disconnect ${model.name}?`,
            body: model.included
              ? `Labels it suggested stay. It is not connected by itself again. To have it back, connect ${model.url} yourself${model.has_api_key ? ", with its key" : ""}.`
              : "Labels it suggested stay. To use it again, you need its key again.",
            action: "Disconnect",
            danger: true,
          },
    );
    if (!yes) return;
    try {
      await http.DELETE("/models/{model_connection_id}", {
        params: { path: { model_connection_id: model.id } },
      });
      onClose();
      await refresh("/orgs/{org_id}/models", "/projects/{project_id}/models");
    } catch (error) {
      toastError(error);
    }
  };
  const preset = presetOf(model);
  return (
    <>
      <div aria-live="polite">
        {check.isPending || never ? (
          <Notice
            title={
              <span className="flex items-center gap-2">
                Asking it a few questions <Spinner className="size-3.5 text-ink-3" />
              </span>
            }
          >
            This shows whether it answers and what it can do. When a server has to load the model
            first, it can take a minute.
          </Notice>
        ) : isStarting(model) ? (
          <Notice title="It is getting ready">{starting(model)}</Notice>
        ) : model.problem ? (
          <Notice
            tone="bad"
            title={model.downloading ? "It cannot download its models" : "It does not answer"}
          >
            {model.downloading ? downloads(model.downloading) : ended(model.problem)}
            {/key was refused/.test(model.problem) && (
              <p className="mt-1">
                Enter the key again below
                {preset?.keyPage && (
                  <>
                    , or make a new one at <Away to={preset.keyPage} />
                  </>
                )}
                .
              </p>
            )}
          </Notice>
        ) : (
          <div>
            <h3 className="font-[620] text-heading">It works</h3>
            <ul className="mt-2 space-y-2 text-body">
              {abilities(model).map((a) => (
                <li key={a} className="flex gap-2.5">
                  <Check className="mt-0.75 size-4 shrink-0 text-good" aria-hidden />
                  {sentence([a])}
                </li>
              ))}
            </ul>
            {model.kind === "decision" &&
              !model.capabilities.some((c) => c.modalities.includes("image")) && (
                <p className="mt-2 text-ink-2 text-small">
                  It did not recognize a test picture, so it is not offered for projects with
                  pictures.
                </p>
              )}
          </div>
        )}
        {runsOn(model) && (
          <p className="mt-3 text-ink-2 text-small">
            It runs on {runsOn(model)}.
            {model.device === "cpu" && " A graphics card would be several times faster."}
          </p>
        )}
        {!never && !check.isPending && (
          <p className="mt-3 flex items-center gap-1.5 text-ink-3 text-small">
            <span>
              Checked <Ago value={model.checked_at} />
              {check.data?.latency_ms != null && `, answered in ${tookFor(check.data.latency_ms)}`}
            </span>
            <Button size="xs" variant="ghost" icon={RotateCw} onClick={run}>
              Check again
            </Button>
          </p>
        )}
      </div>
      {!never && !model.problem && <TryIt model={model} />}
      <div className="mt-9">
        <Guide title="Key, address and name" open={!!model.problem}>
          <ModelForm
            key={model.id}
            model={model}
            onSaved={() => onChanged(false)}
            onChanged={onChanged}
          />
        </Guide>
      </div>
      <div className="mt-9 border-t pt-5">
        <Button className="text-bad" onClick={disconnect}>
          {model.trained_here ? "Delete model…" : "Disconnect…"}
        </Button>
        <p className="mt-2 text-ink-3 text-small">
          Labels it suggested stay. {destination(model.url)}{" "}
          {model.included && "The settings of this server connected it."}
        </p>
      </div>
    </>
  );
}

function Away({ to, children }: { to: string; children?: ReactNode }) {
  return (
    <a
      href={to}
      target="_blank"
      rel="noreferrer"
      className="text-accent-ink underline-offset-3 hover:underline"
    >
      {children ?? to.replace("https://", "")}
      <ExternalLink className="mb-0.5 ml-1 inline size-3" aria-hidden />
    </a>
  );
}

// --- The connection ----------------------------------------------------------------------

function ModelForm({
  preset,
  model,
  taken = [],
  onBack,
  onSaved,
  onChanged,
}: {
  preset?: Preset;
  model?: Model;
  taken?: string[];
  onBack?: () => void;
  onSaved: (model: Model) => void;
  onChanged: (isChanged: boolean) => void;
}) {
  const org = useOrg();
  const kind = (model?.kind ?? preset?.kind ?? "http") as Schemas["ModelIn"]["kind"];
  const start = {
    name: model?.name ?? unused(preset?.name ?? "", taken),
    url: model?.url ?? preset?.url ?? "",
    model: model?.model ?? preset?.model ?? "",
    prompt: model?.prompt ?? "",
    key: "",
  };
  const [form, setForm] = useState(start);
  const [error, setError] = useState<unknown>(null);
  const [isSaving, setSaving] = useState(false);
  const isHosted = !!preset?.keyPage;
  // For a hosted preset only the key is missing; the rest is there for those who look for it.
  const [showAll, setShowAll] = useState(!isHosted || !preset.model);
  const isChanged = Object.keys(start).some(
    (k) => form[k as keyof typeof form] !== start[k as keyof typeof start],
  );
  const put = (changes: Partial<typeof form>) => {
    setForm({ ...form, ...changes });
    onChanged(true);
  };
  const keyPage = preset?.keyPage ?? (model && presetOf(model)?.keyPage);
  const keyFirst = isHosted || !!model?.has_api_key;
  const needsKey = isHosted && !form.key;
  const wrong = (field: string) => (error instanceof ApiError ? error.field(field) : undefined);
  const isShown = ["url", "name", "model", "api_key"].some(wrong);

  async function save(): Promise<void> {
    setSaving(true);
    setError(null);
    const body: Schemas["ModelIn"] = {
      name: form.name,
      kind,
      url: form.url,
      model: kind === "http" ? null : form.model,
      prompt: form.prompt || null,
      ...(form.key && { api_key: form.key }),
    };
    try {
      const { data } = model
        ? await http.PUT("/models/{model_connection_id}", {
            params: { path: { model_connection_id: model.id } },
            body,
          })
        : await http.POST("/orgs/{org_id}/models", { params: { path: { org_id: org.id } }, body });
      await refresh("/orgs/{org_id}/models", "/projects/{project_id}/models");
      setForm({ ...form, key: "" });
      onSaved(data!);
    } catch (e) {
      setError(e);
      setShowAll(true);
    } finally {
      setSaving(false);
    }
  }

  const key = (
    <Field
      label="API key"
      optional={!isHosted && !model?.has_api_key}
      error={wrong("api_key") ?? (isCode(error, "key_needed") ? messageOf(error) : undefined)}
      hint={
        keyPage ? (
          <>
            Make one at <Away to={keyPage} />. It is stored encrypted and never shown again.
          </>
        ) : (
          "Only if the server asks for one. It is stored encrypted and never shown again."
        )
      }
    >
      <Input
        type="password"
        autoComplete="off"
        autoFocus={isHosted}
        value={form.key}
        placeholder={model?.has_api_key ? "Saved. Enter another one to replace it" : ""}
        onChange={(e) => put({ key: e.target.value.trim() })}
      />
    </Field>
  );
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {keyFirst && key}
      {showAll ? (
        <>
          <Field
            label="Address"
            error={
              wrong("url") ?? (isCode(error, "blocked_address") ? messageOf(error) : undefined)
            }
            hint={
              <>
                {form.url
                  ? destination(form.url)
                  : "The address of the API, such as http://gpu-1:8000"}
                {preset?.inCompose && form.url === preset.url && (
                  <TextButton className="block" onClick={() => put({ url: preset.inCompose })}>
                    In Docker Compose it is {preset.inCompose}
                  </TextButton>
                )}
              </>
            }
          >
            <Input
              value={form.url}
              autoFocus={!isHosted && !model}
              spellCheck={false}
              onChange={(e) => put({ url: e.target.value })}
            />
          </Field>
          {kind !== "http" && (
            <Field
              label="Model"
              error={wrong("model")}
              hint={
                kind === "decision"
                  ? "A fixed version keeps what you measured true. A name like “latest” changes without notice."
                  : "The name the server knows it by"
              }
            >
              <Input
                value={form.model}
                spellCheck={false}
                className="font-mono text-small"
                onChange={(e) => put({ model: e.target.value })}
              />
            </Field>
          )}
          {!keyFirst && key}
          <Field
            label="Name"
            error={wrong("name") ?? (isCode(error, "name_taken") ? messageOf(error) : undefined)}
            hint="What people see next to its suggestions"
          >
            <Input value={form.name} onChange={(e) => put({ name: e.target.value })} />
          </Field>
          {kind !== "http" && (
            <Field
              label="More instructions"
              optional
              hint="It always gets the instructions of the project. This is added to them."
            >
              <Textarea
                rows={2}
                value={form.prompt}
                onChange={(e) => put({ prompt: e.target.value })}
              />
            </Field>
          )}
        </>
      ) : (
        <p className="text-ink-2 text-small">
          {destination(form.url)}{" "}
          {preset?.price != null &&
            `It charges ${rate(preset.price)} for a million tokens it reads. `}
          <TextButton onClick={() => setShowAll(true)}>
            Change the name, address or model
          </TextButton>
        </p>
      )}
      {error != null && !isShown && !isKnown(error) && (
        <Notice tone="bad">{messageOf(error)}</Notice>
      )}
      <div className={cn("flex gap-2", model ? "justify-start" : "justify-end pt-2")}>
        {onBack && <Button onClick={onBack}>Back</Button>}
        <Button
          type="submit"
          variant={model ? "secondary" : "primary"}
          loading={isSaving}
          disabled={
            !form.name ||
            !hostOf(form.url) ||
            needsKey ||
            (kind !== "http" && !form.model) ||
            (model && !isChanged)
          }
        >
          {model ? "Save" : "Connect"}
        </Button>
      </div>
    </form>
  );
}

const isCode = (error: unknown, code: string): boolean =>
  error instanceof ApiError && error.code === code;
const isKnown = (error: unknown): boolean =>
  ["key_needed", "blocked_address", "name_taken"].some((c) => isCode(error, c));

/** Jev, or Jev 2 when there is one: suggestions are told apart by the name of their model. */
function unused(name: string, taken: string[]): string {
  if (!name || !taken.includes(name)) return name;
  let n = 2;
  while (taken.includes(`${name} ${n}`)) n++;
  return `${name} ${n}`;
}
