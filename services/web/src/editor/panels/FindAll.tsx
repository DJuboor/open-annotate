/**
 * One button that finds everything of the classes of a project: in a picture at once, and in a
 * video while people go on. In an ECG it finds the heartbeats. The models for it came with the
 * installation, see finder.py and heart.py.
 */
import { Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, http, type Schemas } from "@/api/client";
import { listed, percent, plural } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton, Meter, messageOf, Notice, Tooltip } from "@/ui";
import { useClasses, useEditor, useSession } from "../context";
import { useEditorActions } from "../Frame";
import { type Label, newId } from "../types";
import { isKnown } from "./suggest";

/** Seconds from which on people hear before they begin how long it takes. */
const LONG = 20;
const NAMES = 4; // classes that are written out, others are counted

export interface Finder {
  /** What the button says. */
  name: string;
  /** What is good to know about it before one relies on it. */
  limits: string;
  /** What it does, in a sentence. */
  about: string;
  /** What it does now, while that takes long. */
  doing?: string;
  /** Names of the classes with boxes that it does not know. */
  unknown: string[];
  /** How many frames of each second it looks at. null for a picture. */
  looks: number | null;
  /** About how long it takes, when that is long enough to say. */
  seconds: number | null;
  /** How much of the video is done, from 0 to 1. null while it is not looking for this person. */
  progress: number | null;
  isBusy: boolean;
  message: { tone: "info" | "bad"; text: string } | null;
  run: () => void;
  stop: () => void;
}

/**
 * null where it cannot help: it is not installed, or knows none of the classes.
 *
 * modelId is for a connected model, which looks through a video in the same way. null is for none.
 */
export function useFinder(
  part?: () => NonNullable<Schemas["PredictIn"]["part"]>,
  modelId?: string | null,
): Finder | null {
  const session = useSession();
  const { permissions, trial } = useEditorActions();
  const readOnly = useEditor((s) => s.readOnly);
  const { task, item } = useEditor((s) => s.workspace);
  const classes = useClasses();
  const isVideo = item.modality === "video";
  const isSeries = item.modality === "series";
  const params = {
    path: { task_id: task.id },
    query: modelId ? { model_connection_id: modelId } : {},
  };
  const [isWanted, setWanted] = useState(false);
  const [isAsking, setAsking] = useState(false);
  const [message, setMessage] = useState<Finder["message"]>(null);
  const asking = useRef<AbortController | null>(null);
  useEffect(() => () => asking.current?.abort(), []);
  const { data, refetch } = api.useQuery(
    "get",
    "/tasks/{task_id}/find",
    { params },
    {
      enabled:
        modelId !== null &&
        !trial &&
        !readOnly &&
        permissions.includes("task.annotate") &&
        (isVideo || isSeries || item.modality === "image"),
      staleTime: Number.POSITIVE_INFINITY,
      retry: false,
      refetchInterval: (q) => (isWanted && isOn(q.state.data) ? 1000 : false),
    },
  );

  const take = (found: Label[]) => {
    const fresh = found.filter((label) => !isKnown(label, session.state.labels));
    const added = fresh.map(
      (l) => ({ ...l, id: newId(), source: "model", edited: false }) as Label,
    );
    session.change((draft) => {
      for (const label of added) draft.put(label);
    });
    if (!added.length) {
      const text = found.length ? "Everything it found is labeled already." : "It found nothing.";
      setMessage({ tone: "info", text });
    } else if (!session.state.selected.size) session.select([added[0]!.id]);
  };
  const latest = useRef(take);
  latest.current = take;
  useEffect(() => {
    if (!isWanted || isAsking || !data || isOn(data)) return;
    setWanted(false);
    if (data.state === "done") latest.current(data.annotations as unknown as Label[]);
    else if (data.state === "failed")
      setMessage({ tone: "bad", text: `It stopped: ${data.problem ?? "nobody knows why"}` });
    else setMessage({ tone: "info", text: "Somebody stopped it." });
  }, [data, isWanted, isAsking]);

  if (modelId === null || !data?.finds.length) return null;

  const run = async () => {
    if (isAsking || isWanted) return;
    const controller = new AbortController();
    asking.current = controller;
    const { signal } = controller;
    setAsking(true);
    setMessage(null);
    try {
      if (isVideo || isSeries) {
        setWanted(true);
        await http.POST("/tasks/{task_id}/find", { params, signal });
        await refetch();
      } else {
        const body = { model_connection_id: data.model_connection_id, task: "detect" } as const;
        const answer = await http.POST("/tasks/{task_id}/predict", {
          params: { path: params.path },
          body: {
            ...body,
            class_ids: data.finds,
            prompt: { points: [] },
            part: part?.(),
          },
          signal,
        });
        if (!signal.aborted) take(answer.data!.annotations as unknown as Label[]);
      }
    } catch (error) {
      if (signal.aborted) return;
      setWanted(false);
      setMessage({ tone: "bad", text: messageOf(error) });
    } finally {
      if (!signal.aborted) setAsking(false);
    }
  };
  const stop = async () => {
    setWanted(false);
    try {
      await http.DELETE("/tasks/{task_id}/find", { params });
      await refetch();
    } catch (error) {
      setMessage({ tone: "bad", text: messageOf(error) });
    }
  };
  const named = (ids: string[]) => ids.map((id) => classes.get(id)?.name ?? id);
  return {
    name: isSeries
      ? "Find the heartbeats"
      : isVideo
        ? "Find and follow everything"
        : "Find everything",
    limits: isSeries
      ? "It marks the R peak of every beat in an ECG. What kind of beat it is, you decide."
      : "Best with everyday things that are not too small. Look for what is tiny or in a crowd yourself.",
    about: isSeries
      ? `Marks each beat as “${named(data.finds)[0]}”. Those that look least like the others of this recording come first, so you check them first.`
      : lookedFor(named(data.finds)),
    unknown: named(data.unknown),
    looks: isVideo ? data.looks_a_second : null,
    seconds: data.state !== "done" && (data.seconds ?? 0) >= LONG ? (data.seconds ?? null) : null,
    progress: isWanted ? (data.progress ?? 0) : null,
    isBusy: isAsking || isWanted,
    message,
    run: () => void run(),
    stop: () => void stop(),
  };
}

const isOn = (found: Schemas["FinderOut"] | undefined): boolean =>
  found?.state === "waiting" || found?.state === "looking";

/** The button, and while it looks through a video how far it is. */
export function FindAll({
  finder,
  look,
  isConnected = false,
}: {
  finder: Finder;
  /** Not the built-in one, which has the shortcut and limits of its own. */
  isConnected?: boolean;
  /** full says below what it looks for, icon is for next to the suggestions that are left. */
  look: "full" | "small" | "icon";
}) {
  const {
    name,
    limits,
    about,
    doing,
    unknown,
    looks,
    seconds,
    progress,
    isBusy,
    message,
    run,
    stop,
  } = finder;
  useShortcuts([{ keys: "shift+g", label: name, group: "Editing", run }], !isConnected);
  if (progress !== null) {
    return (
      <div className="flex min-h-7 flex-1 items-center gap-3">
        <span role="status" className="min-w-0 flex-1 text-ink-2">
          {doing ?? (isConnected ? "Looking" : name.replace(/^Find( and follow)?/, "Finding"))}
        </span>
        <span className="num text-ink-3">{percent(progress)}</span>
        <Meter value={progress} />
        <IconButton icon={X} label="Stop looking" size="xs" onClick={stop} />
      </div>
    );
  }
  if (look === "icon")
    return (
      <IconButton
        icon={Sparkles}
        label={name}
        keys="shift+g"
        size="xs"
        disabled={isBusy}
        onClick={run}
      />
    );
  const often = looks ? ` It looks at ${looks} pictures of every second.` : "";
  const whole = `${about}${often}${seconds ? ` Takes ${aboutTime(seconds)}, and you can label meanwhile.` : ""}`;
  const isFull = look === "full";
  return (
    <div className="min-w-0 flex-1 space-y-2">
      <Tooltip
        content={isConnected ? "You can go on labeling while it looks" : limits}
        keys={isConnected ? undefined : "shift+g"}
      >
        <Button
          size={isFull ? "md" : "xs"}
          className={isFull ? "w-full" : undefined}
          icon={Sparkles}
          loading={isBusy}
          onClick={run}
        >
          {name}
        </Button>
      </Tooltip>
      {isFull && (
        <p className="text-pretty text-ink-2 text-small">
          {whole}
          {unknown.length > 0 && ` It does not know ${some(unknown)}.`}
        </p>
      )}
      {message?.tone === "bad" ? (
        <Notice tone="bad">{message.text}</Notice>
      ) : (
        message && (
          <p role="status" className="text-ink-2 text-small">
            {message.text}
          </p>
        )
      )}
    </div>
  );
}

const some = (names: string[]): string =>
  listed(
    names.length > NAMES + 1 ? [...names.slice(0, NAMES), `${names.length - NAMES} more`] : names,
  );
const lookedFor = (names: string[]): string => `Looks for ${some(names)}.`;
const aboutTime = (seconds: number): string =>
  seconds < 50 ? "less than a minute" : `about ${plural(Math.round(seconds / 60) || 1, "minute")}`;
