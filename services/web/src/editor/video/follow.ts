/** Lets a connected model follow an object from the frame on screen. */
import { useEffect, useMemo, useRef, useState } from "react";
import { api, http, type Schemas } from "@/api/client";
import { useOrg } from "@/shell/me";
import { toast, toastError } from "@/ui";
import { boundsOf as boundsOfForm, type Form } from "../canvas/convert";
import { clamp, type ShapeData } from "../canvas/geometry";
import { useEditor, useSession } from "../context";
import { type Keyframe, type Label, newId, type Track } from "../types";
import type { Here, TrackLabel } from "./acts";
import type { Playback } from "./player";
import { attributesAt, endAt, indexAt, joined, shapeAt } from "./tracks";

const FURTHEST = 999; // frames that models accept at once

const PIECE = 30; // frames of the first request, which shows how quick the model is
const SECONDS = 12; // how long every other request should take, so that people see how far it is
const PATIENCE = 40; // the server waits a minute for a model

export interface Follow {
  /** The model that is asked. */
  name: string;
  /** null while it follows nothing. */
  progress: Progress | null;
  busy: boolean;
  can: (at: Here) => boolean;
  /** Whether frames come after this one. */
  reaches: (player: Playback) => boolean;
  run: (at: Here) => Promise<void>;
  /** What was followed up to now stays. */
  stop: () => void;
}
export interface Progress {
  /** The number of the object, and of how many. */
  at: number;
  of: number;
  /** How much of all of it is done, from 0 to 1. */
  share: number;
}

/** null when no connected model can follow objects in a video. */
export function useFollow(): Follow | null {
  const session = useSession();
  const org = useOrg();
  const { task } = useEditor((s) => s.workspace);
  const readOnly = useEditor((s) => s.readOnly);
  const [progress, setProgress] = useState<Progress | null>(null);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  const { data: models } = api.useQuery(
    "get",
    "/orgs/{org_id}/models",
    { params: { path: { org_id: org.id } } },
    { enabled: !readOnly, staleTime: Number.POSITIVE_INFINITY, retry: false },
  );
  const model = useMemo(
    () =>
      // The built-in one finds by itself and takes no object to follow.
      models?.find(
        (m) =>
          m.kind !== "built-in" &&
          m.capabilities.some((c) => c.task === "track" && c.modalities.includes("video")),
      ),
    [models],
  );
  if (!model) return null;

  /** From the last keyframe on, because what comes after it was placed by a person. */
  const canFollow = (label: TrackLabel, { frame, player }: Here) =>
    !["keypoints", "polyline"].includes(label.kind) &&
    frame < player.count - 1 &&
    indexAt(label.data, frame) === label.data.keyframes.length - 1 &&
    shapeAt(label.data, frame) !== null;
  const can = (at: Here) =>
    at.tracks.length > 0 && at.tracks.every((label) => canFollow(label, at));

  /** Asks for the frames after this one piece by piece, each from where the last one ended. */
  const follow = async (
    label: TrackLabel,
    { frame, player: { count } }: Here,
    signal: AbortSignal,
    tell: (share: number) => void,
  ): Promise<TrackLabel | null> => {
    let found: TrackLabel | null = null;
    let [from, length] = [frame, PIECE];
    let shape = shapeAt(label.data, frame);
    let isAgain = false;
    while (shape && from < count - 1 && !signal.aborted) {
      const { x0, y0, x1, y1 } = boundsOf((found ?? label).kind, shape as ShapeData);
      const to = Math.min(count - 1, from + length);
      const started = performance.now();
      const ask = http.POST("/tasks/{task_id}/predict", {
        params: { path: { task_id: task.id } },
        body: {
          model_connection_id: model.id,
          task: "track",
          prompt: { points: [], box: [x0, y0, x1 - x0, y1 - y0], frame: from, track_to: to },
          class_ids: [label.class_id],
        },
        signal,
      });
      const answer = await ask.catch((error) => {
        if (!signal.aborted) throw error;
      });
      const next: TrackLabel | null = suggestionFor(label, answer?.data?.annotations[0], from);
      const seconds = (performance.now() - started) / 1000;
      const most = Math.min(FURTHEST, Math.floor(((to - from) * PATIENCE) / seconds));
      if (to < count - 1 && most > to - from && !isAgain && !(next && shapeAt(next.data, to))) {
        // It may only be behind something. The model remembers it within one request.
        [length, isAgain] = [most, true];
        continue;
      }
      isAgain = false;
      if (!next) break;
      found = { ...next, data: found ? joined(found.data, next.data) : next.data };
      length = clamp(Math.round(((to - from) * SECONDS) / seconds), PIECE / 2, FURTHEST);
      from = to;
      shape = shapeAt(found.data, from);
      tell((from - frame) / (count - 1 - frame));
    }
    return found;
  };

  const run = async (at: Here) => {
    const { frame, tracks } = at;
    if (running.current || !can(at)) return;
    running.current = new AbortController();
    const { signal } = running.current;
    const [together, several] = [`follow:${Date.now()}`, tracks.length > 1];
    let done = 0;
    try {
      for (const [i, label] of tracks.entries()) {
        const tell = (share: number) =>
          setProgress({ at: i + 1, of: tracks.length, share: (i + share) / tracks.length });
        tell(0);
        const found = await follow(label, at, signal, tell);
        const now = session.state.labels.get(label.id);
        if (session.state.readOnly) return;
        if (!found || !now) continue;
        const ended = endAt(now.data as Track, frame) ?? (now.data as Track);
        done += 1;
        session.change((draft) => {
          if (several) {
            // Nobody wants to join each one by hand, so these go on as suggestions themselves.
            const { source, confidence, edited } = found;
            const data = joined(ended, found.data);
            const whole = { ...now, kind: found.kind, data, source, confidence, edited };
            draft.put(whole as Label, true);
          } else {
            draft.put({ ...now, data: ended } as Label);
            draft.put(found as Label);
          }
        }, together);
        if (!several) session.select([label.id, found.id]);
        if (signal.aborted) break;
      }
      if (!done && signal.aborted) return;
      if (!done) toast(`${model.name} did not find ${several ? "them" : "it"} in the next frames`);
      else if (several)
        toast(`Followed ${done} of ${tracks.length}. Play to check them, Enter says one is right`);
      else toast("Check the dashed track, then press U to join it to yours");
    } catch (error) {
      toastError(error);
    } finally {
      running.current = null;
      setProgress(null);
    }
  };
  const busy = progress !== null;
  return {
    name: model.name,
    progress,
    busy,
    can,
    reaches: (p) => p.at < p.count - 1,
    run,
    stop: () => running.current?.abort(),
  };
}

const boundsOf = (kind: Label["kind"], data: ShapeData) => boundsOfForm({ kind, data } as Form);

/** What the model found after this frame, as a track that waits for somebody to check it. */
function suggestionFor(
  label: TrackLabel,
  found: Schemas["AnnotationIn"] | undefined,
  frame: number,
): TrackLabel | null {
  if (!found || !("keyframes" in found.data)) return null;
  const track = found.data as unknown as Track;
  const later = track.keyframes.filter((k) => k.frame > frame);
  // It goes on right after this frame, also when the model names a place only now and then.
  const next = later[0]?.frame === frame + 1 ? null : shapeAt(track, frame + 1);
  if (next)
    later.unshift({ frame: frame + 1, shape: next, hidden: false, attributes: {} } as Keyframe);
  while (later[0]?.hidden) later.shift();
  if (!later.length) return null;
  // Models answer with outlines or masks. For a box, the box around them is what is wanted.
  const boxed = label.kind === "bbox" && found.kind !== "bbox";
  const attributes = { ...attributesAt(label.data, frame) };
  const keyframes = later.map((k) => {
    if (!boxed) return { ...k, attributes };
    const { x0, y0, x1, y1 } = boundsOf(found.kind, k.shape as ShapeData);
    return { ...k, shape: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, attributes };
  });
  return {
    id: newId(),
    class_id: label.class_id,
    kind: boxed ? "bbox" : found.kind,
    data: { ...track, keyframes },
    attributes: label.attributes,
    source: "model",
    confidence: found.confidence ?? null,
    edited: false,
  } as unknown as TrackLabel;
}
