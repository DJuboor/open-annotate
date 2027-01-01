/** Who answers when people talk: models that are connected, each with instructions of its own. */
import { Plus, X } from "lucide-react";
import { useState } from "react";
import { api } from "@/api/client";
import { cn } from "@/lib/cn";
import { ModelSheet } from "@/pages/settings/models/ModelSheet";
import { GROUPS, hostOf } from "@/pages/settings/models/presets";
import { isNearby } from "@/pages/settings/models/words";
import { useCan, useOrg } from "@/shell/me";
import {
  Badge,
  Button,
  Field,
  IconButton,
  Input,
  LoadError,
  Skeleton,
  Textarea,
  TextButton,
  Waiting,
} from "@/ui";
import { canReply, nameOf, type Speaker } from "./talks";

const MOST = 8;
const presets = GROUPS.flatMap((g) => g.presets);
/** What can hold a conversation. The other connections only judge or mark. */
const TALKING: typeof GROUPS = [
  {
    title: "Language models",
    about: "Anything with the OpenAI chat API.",
    presets: presets.filter((p) => p.kind === "openai"),
  },
  {
    title: "Your own function",
    about: "Any Python function that answers messages, served with the SDK.",
    presets: presets.filter((p) => p.id === "own-server"),
  },
];

export const useModels = () =>
  api.useQuery("get", "/orgs/{org_id}/models", { params: { path: { org_id: useOrg().id } } });

export function Speakers({
  speakers,
  onChange,
  wanted,
}: {
  speakers: Speaker[];
  onChange: (speakers: Speaker[]) => void;
  /** How many answer each message. */
  wanted: number;
}) {
  const { data: models, error, refetch } = useModels();
  const canConnect = useCan("integrations.manage");
  // The connection that is being made, or the one that was just made and is being checked.
  const [connecting, setConnecting] = useState<string | null>(null);
  if (error && !models) return <LoadError error={error} retry={refetch} className="py-6" />;
  if (!models)
    return (
      <Waiting>
        <div className="space-y-3">
          <Skeleton className="h-16 w-full rounded-md" />
          <Skeleton className="h-16 w-full rounded-md" />
        </div>
      </Waiting>
    );
  const able = models.filter(canReply);
  const add = (model_id: string) => onChange([...speakers, { model_id, name: "", system: "" }]);
  const put = (at: number, change: Partial<Speaker>) =>
    onChange(speakers.map((s, i) => (i === at ? { ...s, ...change } : s)));
  const missing = wanted - speakers.length;
  return (
    <>
      {speakers.length + able.length > 0 && (
        <ol className="space-y-2.5" aria-label="Who answers">
          {speakers.map((s, i) => (
            <Chosen
              key={`${i} of ${speakers.length}`} // the same model can be in it twice
              speaker={s}
              name={nameOf(s, models)}
              onChange={(change) => put(i, change)}
              onRemove={() => onChange(speakers.filter((_, at) => at !== i))}
            />
          ))}
          {/* Their places are there before, so the list below stays under the pointer. */}
          {Array.from({ length: Math.max(0, missing) }, (_, i) => (
            <li
              key={`free ${i}`}
              className="flex h-14.5 items-center rounded-md border border-line-2 border-dashed pl-4 text-body text-ink-3 pointer-coarse:h-16"
            >
              {speakers.length + i ? "One more model" : "A model from the list below"}
            </li>
          ))}
        </ol>
      )}
      {able.length > 0 && speakers.length < MOST && (
        <section className="mt-7">
          <h2 className="font-[620] text-body">Connected models</h2>
          {speakers.length > 0 && missing > 0 && able.length === 1 && (
            <p className="mt-1 max-w-[58ch] text-pretty text-ink-2 text-small">
              Connect another one, or add the same again with other instructions to compare those.
            </p>
          )}
          <ul className="mt-1.5">
            {able.map((m) => (
              <li key={m.id} className="flex min-h-14 items-center gap-3 border-b last:border-0">
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-[560] text-body">{m.name}</span>
                  {/* Empty for somebody who manages this project and no other. */}
                  {m.url && (
                    <span className="block truncate text-ink-3 text-small">
                      {hostOf(m.url)}
                      {isNearby(m.url) && ", inside your network"}
                    </span>
                  )}
                </span>
                {m.problem && <Badge tone="bad">Does not answer</Badge>}
                <Button size="sm" aria-label={`Add ${m.name}`} onClick={() => add(m.id)}>
                  {speakers.some((s) => s.model_id === m.id) ? "Add again" : "Add"}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!able.length && (
        <p className="mb-5 max-w-[56ch] text-pretty text-reading text-ink-2">
          {canConnect
            ? "No model is connected that can answer. It can run on your own machine, for example with Ollama or vLLM, or at a service for which you have a key. A Python function works too."
            : "No model is connected that can answer. Ask somebody who manages the models of your organization to connect one."}
        </p>
      )}
      {canConnect && (
        <Button
          icon={Plus}
          size={able.length ? "sm" : "lg"}
          variant={able.length ? "ghost" : "primary"}
          className={cn(able.length > 0 && "mt-2 -ml-2")}
          onClick={() => setConnecting("new")}
        >
          Connect {able.length ? "another model" : "a model"}
        </Button>
      )}
      {connecting && (
        <ModelSheet
          model={models.find((m) => m.id === connecting)}
          models={models}
          groups={TALKING}
          onOpen={setConnecting}
          onClose={() => {
            // Who connects a model here wants it to answer here.
            const made = models.find((m) => m.id === connecting);
            if (made && canReply(made) && !made.problem) add(made.id);
            setConnecting(null);
          }}
        />
      )}
    </>
  );
}

/** One that answers: what the results call it, and what it is told before the conversation. */
function Chosen({
  speaker,
  name,
  onChange,
  onRemove,
}: {
  speaker: Speaker;
  name: string;
  onChange: (change: Partial<Speaker>) => void;
  onRemove: () => void;
}) {
  const [open, setOpen] = useState(!!speaker.system || speaker.temperature != null);
  const [warmth, setWarmth] = useState(speaker.temperature?.toString() ?? "");
  return (
    <li className="rounded-md bg-surface p-3 pl-4 shadow-card">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-[600] text-body">{name}</span>
        {!open && (
          <TextButton className="shrink-0 px-1 text-small" onClick={() => setOpen(true)}>
            Name and instructions
          </TextButton>
        )}
        <IconButton icon={X} label={`Remove ${name}`} onClick={onRemove} />
      </div>
      {open && (
        <div className="mt-2 space-y-4 pr-1 pb-2">
          <Field label="Instructions it gets first" optional>
            <Textarea
              rows={3}
              value={speaker.system ?? ""}
              placeholder="You help the guests of a hotel. Answer in two sentences"
              onChange={(e) => onChange({ system: e.target.value })}
            />
          </Field>
          <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_9rem]">
            <Field
              label="Name in the results"
              optional
              hint="People who judge the answers never see it"
            >
              <Input
                value={speaker.name ?? ""}
                placeholder={name}
                maxLength={80}
                onChange={(e) => onChange({ name: e.target.value })}
              />
            </Field>
            <Field label="Temperature" optional hint="0 to 2">
              <Input
                type="number"
                inputMode="decimal"
                min={0}
                max={2}
                step={0.1}
                value={warmth}
                onChange={(e) => {
                  setWarmth(e.target.value);
                  const n = Number(e.target.value);
                  if (!e.target.value) onChange({ temperature: null });
                  else if (n >= 0 && n <= 2) onChange({ temperature: n });
                }}
              />
            </Field>
          </div>
        </div>
      )}
    </li>
  );
}
