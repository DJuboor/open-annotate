/** The follower of the open task, and whether there is one. */
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/api/client";
import { useOrg } from "@/shell/me";
import { toast } from "@/ui";
import { BrowserSegmenter } from "../../canvas/tools/smart/segmenter";
import { useEditor, useSession } from "../../context";
import { useSegmenter } from "../../image/SmartSelect";
import type { Step } from "../../session";
import type { Player } from "../player";
import { Engine } from "./engine";
import { Follower } from "./follower";
import type { FollowerFiles } from "./worker";

const SOON = 1_000; // ms after which the model is loaded, when the page has what it needs more

/** One model for all tasks, so that moving on to the next one does not load it again. */
let inBrowser: Engine | null = null;

/** null when nothing can be followed here. */
export function useFollower(player: Player | null): Follower | null {
  const session = useSession();
  const org = useOrg();
  const readOnly = useEditor((s) => s.readOnly);
  const { data: models } = api.useQuery("get", "/browser-models", {}, { staleTime: 6e5 });
  const connected = api.useQuery(
    "get",
    "/orgs/{org_id}/models",
    { params: { path: { org_id: org.id } } },
    { enabled: !readOnly, staleTime: Number.POSITIVE_INFINITY, retry: false },
  );
  const onServer = useMemo(
    () =>
      // The built-in one finds by itself and takes no object to follow.
      connected.data?.find(
        (m) =>
          m.kind !== "built-in" &&
          m.capabilities.some((c) => c.task === "track" && c.modalities.includes("video")),
      )?.id ?? null,
    [connected.data],
  );
  const isKnown = !connected.isLoading;
  // Without a graphics card an outline would take seconds.
  const segmenter = useSegmenter();
  const outlines = "gpu" in navigator && segmenter instanceof BrowserSegmenter ? segmenter : null;
  const [follower, setFollower] = useState<Follower | null>(null);
  // Somebody can draw before all of this is known. That is followed as soon as it is.
  const missed = useRef<Step[]>([]);
  useEffect(() => {
    session.onStep = (step) => missed.current.push(step);
    return () => {
      missed.current = [];
      session.onStep = null;
    };
  }, [session]);
  useEffect(() => {
    const model = models?.find((m) => m.config.task === "follow");
    if (!player || readOnly || !models || !isKnown || !(model || onServer)) return;
    if (model) inBrowser ??= new Engine(model as unknown as FollowerFiles);
    const slow = (pace: number) =>
      toast(
        `Following takes ${Math.ceil((pace * player.fps) / 1000)} seconds for each second of video on this device. You can go on meanwhile`,
      );
    const made = new Follower(session, player, model ? inBrowser : null, outlines, onServer, slow);
    setFollower(made);
    const { labels } = session.state;
    for (const step of missed.current.splice(0)) {
      const isNow = [...step].filter(([id, { after }]) => labels.get(id)?.data === after?.data);
      made.changed(new Map(isNow));
    }
    if (import.meta.env.DEV) Object.assign(window, { follower: made });
    // These are 23 MB. A phone gets them once somebody draws.
    const isWanted = () =>
      made.store.getState().isOn && window.matchMedia("(pointer: fine)").matches;
    const timer = setTimeout(() => isWanted() && made.prepare(), SOON);
    return () => {
      clearTimeout(timer);
      made.destroy();
      setFollower(null);
    };
  }, [session, player, readOnly, models, isKnown, outlines, onServer]);
  return follower;
}
