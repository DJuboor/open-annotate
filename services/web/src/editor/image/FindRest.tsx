/** "Find the rest": the card with what a model found, and the ways to ask for it. */
import { Check, ScanSearch, WandSparkles, X } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useStore } from "zustand";
import { api } from "@/api/client";
import { cn } from "@/lib/cn";
import { bytes, percent } from "@/lib/format";
import { hasGpu } from "@/lib/gpu";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton, Meter, Slider, Spinner, Swatch, Tooltip } from "@/ui";
import type { Board } from "../canvas/board";
import { clamp } from "../canvas/geometry";
import { RestTool, shownOf } from "../canvas/tools/rest";
import { BrowserFinder, type Finder, ServerFinder } from "../canvas/tools/smart/finder";
import { BrowserSegmenter, type Segmenter, type Subject } from "../canvas/tools/smart/segmenter";
import type { FinderFiles } from "../canvas/tools/smart/worker";
import { useEditor } from "../context";
import { useSmall } from "../Frame";
import type { Help } from "../panels/Models";
import { Bar } from "../WorkBar";
import { useConnected } from "./SmartSelect";

const USED = "oa-find-rest";

/** What finds things: a connected model that takes examples, or else one in this browser. */
function useFinder(segmenter: Segmenter | null): Finder | null {
  const inBrowser = useBrowserFinder(segmenter);
  const taskId = useEditor((s) => s.workspace.task.id);
  const modality = useEditor((s) => s.workspace.item.modality);
  const { data: connected } = useConnected();
  const onServer = connected?.find((m) =>
    m.capabilities.some(
      (c) => c.task === "detect" && c.by_example && c.modalities.includes(modality),
    ),
  )?.id;
  return useMemo(
    () => (onServer ? new ServerFinder(taskId, onServer, inBrowser) : inBrowser),
    [onServer, taskId, inBrowser],
  );
}

/** This needs a graphics card. */
function useBrowserFinder(segmenter: Segmenter | null): Finder | null {
  const { data: models } = api.useQuery("get", "/browser-models", {}, { staleTime: 6e5 });
  const model = models?.find((m) => m.config.task === "find");
  const [finder, setFinder] = useState<Finder | null>(null);
  useEffect(() => {
    if (!model || !(segmenter instanceof BrowserSegmenter)) return setFinder(null);
    let isStale = false;
    void hasGpu().then((can) => {
      if (can && !isStale) setFinder(new BrowserFinder(segmenter, model as unknown as FinderFiles));
    });
    return () => {
      isStale = true;
    };
  }, [model, segmenter]);
  return finder;
}

/** Adds the tool once there is a model for it. Null while there is none. */
export function useFindRest(
  board: Board | null,
  /** What is on screen. null while nothing is, or when it may not be read. */
  look: (() => Subject | null) | null,
  segmenter: Segmenter | null,
): RestTool | null {
  const finder = useFinder(segmenter);
  const readOnly = useEditor((s) => s.readOnly);
  const [tool, setTool] = useState<RestTool | null>(null);
  const usable = !!board?.draws && !!finder && !!look && !readOnly;
  useEffect(() => {
    if (!usable) return;
    const tool = new RestTool(board);
    board.addTool("rest", tool);
    board.store.setState({ findRest: () => void tool.start() });
    setTool(tool);
    return () => {
      tool.cancel();
      board.store.setState({ findRest: null });
      setTool(null);
    };
  }, [board, usable]);
  useEffect(() => {
    if (tool) Object.assign(tool, { finder, segmenter, look });
  }, [tool, finder, segmenter, look]);
  // The model is on this computer already then, and only has to start.
  useEffect(() => {
    if (!finder?.prepare || !tool || !localStorage.getItem(USED)) return;
    const timer = setTimeout(() => void finder.prepare?.().catch(() => {}), 1500);
    return () => clearTimeout(timer);
  }, [finder, tool]);
  useShortcuts(
    [
      {
        keys: "shift+j",
        label: "Find everything that looks like the selected label",
        group: "Drawing",
        run: () => void tool?.start(),
      },
    ],
    !!tool,
  );
  return tool;
}

/** Whether the card is open. */
export const useIsFinding = (tool: RestTool | null): boolean => {
  const [isOpen, setOpen] = useState(false);
  useEffect(() => {
    if (!tool) return setOpen(false);
    setOpen(tool.busy);
    return tool.store.subscribe(({ rest }) => setOpen(rest !== null));
  }, [tool]);
  return isOpen;
};

/** The chosen class, while nothing is marked with it: then its name says what to find. */
const useByName = (): string | null =>
  useEditor(({ labels, selected, activeClass, workspace }) => {
    if (selected.size || [...labels.values()].some((l) => l.class_id === activeClass)) return null;
    return workspace.label_schema.classes?.find((c) => c.id === activeClass)?.name ?? null;
  });

/** Offers that in the bar, or else what stands there otherwise. */
export function FindByName({ tool, children }: { tool: RestTool | null; children: ReactNode }) {
  const name = useByName();
  if (!tool || !name) return children;
  return (
    <Tooltip content="A model goes by the name of the class" keys="shift+j">
      <Button size="sm" variant="ghost" icon={ScanSearch} onClick={() => void tool.start()}>
        Find every {name}
      </Button>
    </Tooltip>
  );
}

/** For the button of everything that models can do: also without a label, by the class alone. */
export function useRestHelp(tool: RestTool | null): Help | null {
  const isOpen = useIsFinding(tool);
  const byName = useByName();
  if (!tool) return null;
  return {
    icon: ScanSearch,
    label: byName ? `Find every ${byName}` : "Find the rest",
    about: byName ? undefined : "Everything that looks like the selected label.",
    keys: "shift+j",
    isOn: isOpen,
    run: () => (isOpen ? tool.cancel() : void tool.start()),
  };
}

/** What was found, and how much of it to take. */
export function RestCard({
  board,
  tool,
  follow,
}: {
  board: Board;
  tool: RestTool;
  /** In a video: keeps them and follows them through the frames that come. */
  follow?: (ids: string[]) => void;
}) {
  const rest = useStore(tool.store, (s) => s.rest);
  const small = useSmall();
  const more = (by: number) => rest && tool.setCount(clamp(rest.count + by, 0, rest.found.length));
  useShortcuts([
    {
      keys: ["arrowleft", "shift+arrowleft"],
      label: "Fewer, with Shift ten fewer",
      group: "Find the rest",
      repeat: true,
      run: (e) => more(e.shiftKey ? -10 : -1),
    },
    {
      keys: ["arrowright", "shift+arrowright"],
      label: "More, with Shift ten more",
      group: "Find the rest",
      repeat: true,
      run: (e) => more(e.shiftKey ? 10 : 1),
    },
    ...(follow
      ? [
          {
            keys: "a",
            label: "Keep them and follow them from here",
            group: "Find the rest",
            run: () => follow(tool.keep(true)),
          },
        ]
      : []),
  ]);
  if (!rest) return null;
  const { owner, phase, found } = rest;
  const count = shownOf(rest).length;
  if (phase === "done") localStorage.setItem(USED, "1");
  const close = (
    <IconButton
      icon={X}
      label="Forget what was found"
      keys="escape"
      size={small ? "md" : "sm"}
      onClick={() => {
        tool.cancel();
        board.tell();
      }}
    />
  );
  const frame = (content: ReactNode) =>
    small ? (
      <div role="group" aria-label="Find the rest" className="shrink-0 px-3 pt-1.5 pb-3">
        {content}
      </div>
    ) : (
      <Bar label="Find the rest">{content}</Bar>
    );
  if (!found.length)
    return frame(
      <div className={cn("flex min-h-8 items-center gap-2.5", !small && "w-88")} role="status">
        <Swatch color={owner.color} className="size-3" />
        <span className="min-w-0 flex-1">
          {phase === "failed" ? (
            rest.error
          ) : phase === "done" ? (
            `${rest.byName ? "Nothing" : "Nothing else"} here looks like ${owner.name}`
          ) : (
            <Progress
              tool={tool}
              looking={`Looking for ${rest.byName ? "every" : "more"} ${owner.name}${rest.isKept ? ". What it finds is kept" : ""}`}
            />
          )}
        </span>
        {close}
      </div>,
    );
  const name = (
    <span className="flex min-w-0 items-center gap-2">
      <Swatch color={owner.color} />
      <span className="max-w-40 truncate font-[600]">{owner.name}</span>
      <span
        className={cn("num whitespace-nowrap text-ink-3", small && follow && "sr-only")}
        role="status"
      >
        {count} {rest.byName ? "found" : "more"}
      </span>
      {phase === "looking" && <Spinner className="size-3.5 text-ink-3" />}
    </span>
  );
  const slider = (
    <span className="flex min-w-0 flex-1 items-center gap-3 text-caption text-ink-2">
      Fewer
      <Slider
        aria-label="How many to show"
        min={0}
        max={found.length}
        value={rest.count}
        onChange={(count) => tool.setCount(count)}
      />
      More
    </span>
  );
  const keep = (
    <Tooltip content="These are right" keys="enter">
      <Button
        size={small ? "md" : "sm"}
        variant="primary"
        icon={Check}
        disabled={!count || rest.isKept}
        onClick={() => board.press("finish")}
      >
        {rest.isKept ? "Keeping all it finds" : <span className="num">Keep {count}</span>}
      </Button>
    </Tooltip>
  );
  const keepAndFollow = follow && (
    <Tooltip content="Keeps them, and they stay on their objects in the frames that come" keys="a">
      <Button
        size={small ? "md" : "sm"}
        icon={WandSparkles}
        disabled={!count}
        onClick={() => follow(tool.keep(true))}
      >
        {small ? "Follow" : "Keep and follow"}
      </Button>
    </Tooltip>
  );
  const hint = (
    <p className="text-caption text-ink-3">
      {!rest.count && !count
        ? "Nothing is surely alike. Move it to More to see what may be"
        : "Tap one to take it away, or tap what is missing"}
    </p>
  );
  if (small)
    return frame(
      <div className="space-y-1.5">
        <div className="flex items-center gap-1">
          {name}
          <span className="flex-1" />
          {close}
          {keepAndFollow}
          {keep}
        </div>
        <div className="flex h-9">{slider}</div>
        {hint}
      </div>,
    );
  return frame(
    <>
      {name}
      <Tooltip content="On the picture, click one to take it away, or click what is missing">
        <span className="mx-3 flex w-56">{slider}</span>
      </Tooltip>
      {close}
      {keepAndFollow}
      {keep}
    </>,
  );
}

/** The first time a model is downloaded, which takes a while. Later there is only the looking. */
function Progress({ tool, looking }: { tool: RestTool; looking: string }) {
  const [state, setState] = useState(tool.segmenter?.store.getState());
  useEffect(() => tool.segmenter?.store.subscribe(setState), [tool]);
  const learning = state?.learning;
  if (!learning && state?.phase !== "loading")
    return (
      <span className="flex items-center gap-2">
        <Spinner className="size-3.5 text-ink-3" />
        {looking}
      </span>
    );
  const share = learning?.share ?? 0;
  if (share === 1) return "Starting the model";
  return (
    <span className="block space-y-1.5">
      <span className="num block">
        Getting the model{learning && `, ${percent(share)} of ${bytes(learning.size)}`}
      </span>
      <Meter value={share} className="w-full" />
      <span className="block text-caption text-ink-3">
        Only the first time. You can close this and go on, the download continues
      </span>
    </span>
  );
}
