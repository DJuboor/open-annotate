/** The models of an organization: what is connected, what each can do, and connecting another. */
import { Boxes, MonitorSmartphone, Plus, Server } from "lucide-react";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { listed, plural } from "@/lib/format";
import { useOrg } from "@/shell/me";
import { Ago, Badge, Button, Empty, LoadError, Meter, Section, Skeleton, Waiting } from "@/ui";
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
  const count = `${plural(models.length, "model")} can suggest labels, and people decide.`;
  if (broken.length) {
    return `${listed(broken)} ${broken.length === 1 ? "does" : "do"} not work. Open it to see why.`;
  }
  if (getReady.length) {
    return `${listed(getReady)} ${getReady.length === 1 ? "is" : "are"} getting ready. This page shows when.`;
  }
  return away.length
    ? `${count} Items they work on leave your network for ${listed(away)}.`
    : `${count} All of them run inside your network.`;
}

/** What a model can do, or what it does before it can. */
function whatOf(m: Model): string {
  if (isStarting(m)) return starting(m);
  if (m.downloading) return downloads(m.downloading);
  return m.capabilities.length ? `${sentence(abilities(m))}.` : "What it can do is not known yet.";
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
                  {runsOn(m) && <span className="block">Runs on {runsOn(m)}</span>}
                  <span className="block" title={m.url}>
                    At {hostOf(m.url)}
                    {isNearby(m.url) && ", inside your network"}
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
          A model labels first, so that people only correct what it got wrong. Use a service with a
          key, or a model on your own machine. Where OpenAnnotate was started with just,{" "}
          <code className="font-mono">just up --models</code> starts models and connects them.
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
const BUILT_IN: Record<string, string> = {
  image:
    "Finds 365 kinds of everyday things in pictures, such as people, vehicles, animals and furniture, and follows them through videos. Weak at small things, crowds and dancers.",
  series:
    "Finds the heartbeats in ECGs and marks their R peaks. What looks least like the other beats of a recording comes first. It does not say what kind of beat it is.",
};

/** The models that came with the installation. */
function OnServer({ models }: { models: Model[] }) {
  return (
    <Section
      title="On this server"
      description="These came with OpenAnnotate and are always there. Nothing is sent anywhere, and they need no key and no graphics card."
    >
      <Rows>
        {models.map(({ id, name, capabilities: [able] }) => (
          <Row
            key={id}
            picture={<Server className="size-5 shrink-0 self-start text-ink-3" aria-hidden />}
            title={name}
            note={BUILT_IN[able?.modalities[0] ?? ""]}
            aside={able?.license && <span className="text-ink-3">{able.license} license</span>}
          />
        ))}
      </Rows>
    </Section>
  );
}

const KNOWN: Record<string, { title: string; note: string }> = {
  edgetam: {
    title: "EdgeTAM",
    note: "Outlines what you click on or draw a box around in pictures.",
  },
  "grounding-dino": {
    title: "Grounding DINO tiny",
    note: "Finds everything in a picture that looks like one label. Needs a graphics card that the browser can use, and downloads 151 MB the first time.",
  },
  uetrack: {
    title: "UETrack",
    note: "Keeps what people draw in a video on its object in the frames that come.",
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
      description="These run on the computer of whoever is labeling. Nothing is sent anywhere, and they need no key."
    >
      <Rows>
        {data.map((m) => (
          <Row
            key={m.id}
            picture={picture}
            title={KNOWN[m.id]?.title ?? m.id}
            note={KNOWN[m.id]?.note}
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
                server to install those that outline what people click on, find the rest and follow
                objects in videos.
              </>
            }
          />
        )}
      </Rows>
    </Section>
  );
}
