/** The models of an organization: what is connected, what each can do, and connecting another. */
import { Boxes, MonitorSmartphone, Plus, Server } from "lucide-react";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { listed, plural } from "@/lib/format";
import { useOrg } from "@/shell/me";
import {
  Ago,
  Badge,
  Button,
  Empty,
  Info,
  LoadError,
  Meter,
  Section,
  Skeleton,
  Waiting,
} from "@/ui";
import { ModelSheet } from "./models/ModelSheet";
import { hostOf, PRESETS } from "./models/presets";
import {
  abilities,
  downloads,
  isBuiltIn,
  isNearby,
  isStarting,
  runsOn,
  sentence,
  starting,
} from "./models/words";
import { Row, Rows, SettingsPage } from "./parts";

type Model = Schemas["ModelOut"];

function stateOf(models: Model[]): string {
  const getReady = models.filter(isStarting).map((m) => m.name);
  const broken = models.filter((m) => m.problem && !isStarting(m)).map((m) => m.name);
  const away = [...new Set(models.filter((m) => !isNearby(m.url)).map((m) => hostOf(m.url)))];
  if (broken.length) return `${listed(broken)} ${broken.length === 1 ? "does" : "do"} not work`;
  if (getReady.length)
    return `${listed(getReady)} ${getReady.length === 1 ? "is" : "are"} getting ready`;
  const count = plural(models.length, "model");
  return away.length
    ? `${count}. Items leave your network for ${listed(away)}.`
    : `${count}, inside your network`;
}

/** What a model can do, or what it does before it can. */
function whatOf(m: Model): string {
  if (isStarting(m)) return starting(m);
  if (m.downloading) return downloads(m.downloading);
  return m.capabilities.length ? sentence(abilities(m)) : "Not known yet";
}

export default function Models() {
  const org = useOrg();
  const { one, set, openPanel, closePanel } = useAddress();
  const all = api.useQuery(
    "get",
    "/orgs/{org_id}/models",
    { params: { path: { org_id: org.id } } },
    { refetchInterval: (q) => (q.state.data?.some(isStarting) ? 3000 : 15_000) },
  );
  const { error, refetch } = all;
  const data = all.data?.filter((m) => !isBuiltIn(m));
  const builtIn = all.data?.filter(isBuiltIn) ?? [];
  const open = one("model");
  const add = (
    <Button variant="primary" icon={Plus} onClick={() => openPanel({ model: "new" })}>
      Connect a model
    </Button>
  );
  return (
    <SettingsPage
      title="Models"
      state={!!data?.length && stateOf(data)}
      actions={!!data?.length && add}
    >
      {error && !data ? (
        <LoadError error={error} retry={refetch} />
      ) : !data ? (
        <Waiting>
          <div className="space-y-7 pt-3">
            {[0, 1].map((i) => (
              <div key={i} className="space-y-2">
                <Skeleton className="w-32" />
                <Skeleton className="w-3/5" />
              </div>
            ))}
          </div>
        </Waiting>
      ) : data.length ? (
        <Rows label="Connected models">
          {data.map((m) => (
            <Row
              key={m.id}
              onOpen={() => openPanel({ model: m.id })}
              title={m.name}
              note={
                <>
                  <span className="num">{whatOf(m)}</span>
                  {m.downloading && (
                    <Meter
                      value={m.downloading.done_mb / m.downloading.total_mb}
                      className="my-1.5 block w-full max-w-72"
                    />
                  )}
                  <span className="block" title={m.url}>
                    {hostOf(m.url)}
                    {runsOn(m) && `, on ${runsOn(m)}`}
                  </span>
                </>
              }
              aside={
                isStarting(m) ? (
                  <Badge tone="accent">Getting ready</Badge>
                ) : m.checked_at ? (
                  <>
                    <span className="text-ink-3">
                      <Ago value={m.checked_at} />
                    </span>
                    <Badge tone={m.problem ? "bad" : "good"}>
                      {m.downloading ? "Cannot download" : m.problem ? "Does not answer" : "Works"}
                    </Badge>
                  </>
                ) : (
                  <Badge>Not checked</Badge>
                )
              }
            />
          ))}
        </Rows>
      ) : (
        <Empty icon={Boxes} title="No model is connected" action={add}>
          A model labels first, and people correct it.{" "}
          <Info>
            Use a service with a key, or a model on your own machine. Where OpenAnnotate was started
            with just, “just up --models” starts models and connects them.
          </Info>
        </Empty>
      )}
      {builtIn.length > 0 && <OnServer models={builtIn} />}
      <InBrowser />
      {open && data && (
        <ModelSheet
          model={data.find((m) => m.id === open)}
          models={data}
          begin={PRESETS.find((p) => p.id === one("kind"))}
          onOpen={(id) => set({ model: id, kind: null })}
          onClose={() => closePanel({ model: null, kind: null })}
        />
      )}
    </SettingsPage>
  );
}

/** What the models do that came with the installation, by what they look at first. */
const BUILT_IN: Record<string, { note: string; about: string }> = {
  image: {
    note: "365 everyday things, in pictures and videos",
    about:
      "Such as people, vehicles, animals and furniture. Weak at small things, crowds and dancers.",
  },
  series: {
    note: "Heartbeats in ECGs",
    about:
      "It marks their R peaks. What looks least like the other beats of a recording comes first. It does not say what kind of beat it is.",
  },
};

/** The models that came with the installation. */
function OnServer({ models }: { models: Model[] }) {
  return (
    <Section
      title="On this server"
      about="They need no key and no graphics card, and nothing is sent anywhere."
    >
      <Rows>
        {models.map(({ id, name, capabilities: [able] }) => (
          <Row
            key={id}
            picture={<Server className="size-5 shrink-0 self-start text-ink-3" aria-hidden />}
            title={name}
            note={<Does {...BUILT_IN[able?.modalities[0] ?? ""]} />}
            aside={able?.license && <span className="text-ink-3">{able.license} license</span>}
          />
        ))}
      </Rows>
    </Section>
  );
}

/** What a model does in a few words, and what else to know about it. */
const Does = ({ note, about }: { note?: string; about?: string }) => (
  <>
    {note} <Info>{about}</Info>
  </>
);

const KNOWN: Record<string, { title: string; note: string; about?: string }> = {
  edgetam: {
    title: "EdgeTAM",
    note: "Outlines what people click on",
  },
  "grounding-dino": {
    title: "Grounding DINO tiny",
    note: "Finds the rest of a kind in a picture",
    about: "Needs a graphics card that the browser can use, and downloads 151 MB the first time.",
  },
  uetrack: {
    title: "UETrack",
    note: "Follows an object through a video",
  },
};

/** Models that every browser runs by itself. */
function InBrowser() {
  const { data } = api.useQuery("get", "/browser-models", {});
  if (!data) return null;
  const picture = (
    <MonitorSmartphone className="size-5 shrink-0 self-start text-ink-3" aria-hidden />
  );
  return (
    <Section
      title="In the browser"
      about="They run on the computer of whoever is labeling. Nothing is sent anywhere."
    >
      <Rows>
        {data.map((m) => (
          <Row
            key={m.id}
            picture={picture}
            title={KNOWN[m.id]?.title ?? m.id}
            note={<Does {...KNOWN[m.id]} />}
            aside={<span className="text-ink-3">{m.license} license</span>}
          />
        ))}
        {data.length === 0 && (
          <Row
            picture={picture}
            title="None is installed"
            note={
              <>
                Run <code className="font-mono">openannotate-server fetch-models</code> on the
                server to install them
              </>
            }
          />
        )}
      </Rows>
    </Section>
  );
}
