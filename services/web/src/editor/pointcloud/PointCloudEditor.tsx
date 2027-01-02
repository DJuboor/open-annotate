/** Boxes in scans of the world around a sensor: a large view, and three that follow the box. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { http } from "@/api/client";
import { cn } from "@/lib/cn";
import { bytes, count, plural } from "@/lib/format";
import { Meter, Segmented } from "@/ui";
import { PEEK } from "../canvas/Thumb";
import { useEditor, useSession } from "../context";
import { EditorFrame, useSmall } from "../Frame";
import { Hint } from "../Hint";
import { NotLoaded } from "../NotLoaded";
import {
  Classes,
  Compare,
  Inspector,
  ItemQuestions,
  LabelList,
  Relations,
  Suggestions,
  useRight,
} from "../panels";
import type { Label } from "../types";
import { framesOf } from "../video/acts";
import { useFrameOfAddress, useWhereSelected } from "../video/context";
import type { PlayerState } from "../video/player";
import { Scrub } from "../video/Scrub";
import { StretchBar } from "../video/StretchBar";
import { LabelDetails, TrackActs } from "../video/TrackPanel";
import { Playing } from "../video/timeline/Playing";
import { Timeline } from "../video/timeline/Timeline";
import { attributesOfDrive } from "./attributes";
import { Keys, ScanBar, useFollowing, ViewBar, ViewTools } from "./Controls";
import type { Cloud } from "./cloud";
import { type Pane, SIDE_NAMES, SIDES } from "./eye";
import { Measures } from "./Measures";
import { PhotoPane } from "./Photo";
import { ScanPlayer } from "./playing";
import { openScans, type Scans } from "./scans";
import { BACKGROUND, hasGraphics } from "./scene";
import { Viewer, type ViewerState } from "./viewer";

const NOT_LOADED =
  "This scan could not be loaded. Check your connection, or whether the file still exists.";

export default function PointCloudEditor() {
  const session = useSession();
  const item = useEditor((s) => s.workspace.item);
  const { scans, player, progress, failed, retry } = useScans(item.url ?? null);
  const host = useRef<HTMLDivElement>(null);
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [graphics] = useState(hasGraphics);

  useEffect(() => {
    if (!scans || !graphics) return;
    const viewer = new Viewer(session, scans, player, host.current!);
    setViewer(viewer);
    if (import.meta.env.DEV) Object.assign(window, { viewer, player });
    void player?.show();
    return () => {
      setViewer(null);
      viewer.destroy();
    };
  }, [session, scans, player, graphics]);
  useWhereSelected(player);

  const small = useSmall();
  const isSelected = useEditor((s) =>
    [...s.selected].some((id) => s.labels.get(id)?.kind === "cuboid"),
  );
  const [wanted, setWanted] = useState<Pane>("main");
  const photo = useStore(viewer?.store ?? NONE, (s) => s.picture);
  const shown = useStore(viewer?.store ?? NONE, (s) => s.shown);
  const hasPhoto = !!viewer?.scans.cameras.size && (small || photo !== "off");
  const isThere = wanted === "main" || (wanted === "camera" ? hasPhoto : isSelected);
  const view = small && isThere ? wanted : "main";
  const isShown = (name: Pane) => (small ? name === view : name === "main" || isSelected);
  // biome-ignore lint/correctness/useExhaustiveDependencies: these say which views there are
  useLayoutEffect(
    () => viewer?.arrange(),
    [viewer, view, isSelected, small, hasPhoto, photo, shown],
  );
  const show = (label: Label) => {
    const frames = player && framesOf(label, player);
    if (!viewer?.boxOf(label) && frames) player.goto(frames[0]);
    viewer?.goTo(label.id);
  };
  const { onRight } = useRight(show);
  const about = viewer && <About viewer={viewer} small={small} onRight={onRight} />;

  return (
    <EditorFrame
      thumb={
        viewer
          ? (openPanel) => <ScanBar viewer={viewer} onDetails={openPanel} onRight={onRight} />
          : undefined
      }
      peek={PEEK}
      tools={viewer && <ViewTools viewer={viewer} />}
      bar={viewer && <ViewBar viewer={viewer} />}
      panel={
        <>
          {small && <div className="in-data-[size=peek]:hidden">{about}</div>}
          <Suggestions />
          <Compare />
          <ItemQuestions />
          {!small && <Classes />}
          <Relations />
          {viewer && <Boxes viewer={viewer} small={small} onOpen={show} />}
          {small ? <Classes /> : about}
        </>
      }
      play={player && <Playing player={player} />}
      bottom={player && (small ? <Scrub player={player} /> : <Timeline player={player} />)}
    >
      {player && <StretchBar player={player} />}
      <div
        ref={host}
        tabIndex={-1}
        role="application"
        aria-label="Scan with boxes. The list of labels on the right works with the keyboard."
        onPointerDown={({ currentTarget: scan, target }) => {
          // React also brings presses on the menu of the cameras here, which closes without focus.
          if (scan.contains(target as Node)) scan.focus({ preventScroll: true });
        }}
        className={cn(
          "absolute inset-0 grid touch-none select-none grid-rows-3 overflow-hidden text-white outline-none [-webkit-touch-callout:none]",
          !small && "grid-cols-[minmax(0,1fr)_clamp(190px,27%,340px)]",
        )}
        style={{ background: BACKGROUND }}
      >
        <div data-pane="main" className={cn("absolute inset-0", !isShown("main") && "hidden")} />
        {SIDE_NAMES.map((name) => (
          <div
            key={name}
            data-pane={name}
            className={cn(
              "relative",
              small ? "row-span-3 mt-13" : "col-start-2 border-white/20 border-l not-last:border-b",
              !isShown(name) && "hidden",
            )}
          >
            {!small && (
              <span className="absolute top-2 left-3 text-caption text-white/80">
                {SIDES[name].title}
              </span>
            )}
          </div>
        ))}
        {viewer && hasPhoto && (!small || view === "camera") && (
          <div
            className={cn(
              "pointer-events-none absolute inset-0 [container-type:size] [&>*]:pointer-events-auto",
              !small && isSelected && "right-[clamp(190px,27%,340px)]",
            )}
          >
            <PhotoPane viewer={viewer} small={small} />
          </div>
        )}
        {viewer && (
          <Notes
            viewer={viewer}
            small={small}
            isSelected={isSelected}
            hasPhoto={hasPhoto}
            view={view}
          />
        )}
      </div>
      {viewer && small && (isSelected || hasPhoto) && (
        <div className="absolute inset-x-0 top-2 flex justify-center">
          <div className="rounded-[13px] bg-raised p-0.5 shadow-pop">
            <Segmented
              aria-label="View"
              value={view}
              onChange={setWanted}
              options={[
                { value: "main", label: "3D" },
                ...(isSelected
                  ? ([
                      { value: "top", label: "Above" },
                      { value: "side", label: "Side" },
                      { value: "front", label: "Front" },
                    ] as const)
                  : []),
                ...(hasPhoto ? [{ value: "camera", label: "Camera" } as const] : []),
              ]}
            />
          </div>
        </div>
      )}
      {viewer && <Keys viewer={viewer} />}
      {failed && item.state !== "failed" && <NotLoaded retry={retry}>{NOT_LOADED}</NotLoaded>}
      {!viewer && !failed && item.state !== "failed" && (
        <div className="absolute inset-0 grid place-items-center text-white">
          {/* A picture of the scan until its points are here. */}
          {item.thumb_url && graphics && (
            <img
              src={item.thumb_url}
              alt=""
              className="absolute inset-0 size-full object-cover opacity-45"
            />
          )}
          <div className="relative flex w-72 flex-col items-center gap-3 text-center">
            {!graphics ? (
              <p>
                This browser cannot draw in 3D. Turn on hardware acceleration in its settings, or
                use another browser. Labels can still be read in the list.
              </p>
            ) : (
              progress && (
                <>
                  <Meter value={progress.loaded / progress.size} className="w-full" />
                  <p className="num text-caption text-white/85">
                    Loading the scan, {bytes(progress.loaded)} of {bytes(progress.size)}
                  </p>
                </>
              )
            )}
          </div>
        </div>
      )}
    </EditorFrame>
  );
}

/** The scans behind an address, how much of the first one has arrived, and who plays them. */
function useScans(url: string | null) {
  const session = useSession();
  const address = useFrameOfAddress();
  const [found, setFound] = useState<{ scans: Scans; player: ScanPlayer<Cloud> | null } | null>(
    null,
  );
  const [failed, setFailed] = useState(false);
  const [progress, setProgress] = useState<{ loaded: number; size: number } | null>(null);
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt loads it again
  useEffect(() => {
    if (!url) return;
    const loading = openScans(url, address.frame);
    let leave = () => {};
    setFailed(false);
    loading.progress.tell = (loaded, size) => setProgress({ loaded, size });
    loading.scans.then(
      (scans) => {
        if (loading.stop.signal.aborted) return scans.destroy();
        scans.renew = async () => {
          const { data } = await http.GET("/tasks/{task_id}", {
            params: {
              path: { task_id: session.state.workspace.task.id },
              query: { stage: session.stage },
            },
          });
          return data?.item.url ?? null;
        };
        const player = scans.count > 1 ? new ScanPlayer(scans) : null;
        const stop = player && address.follow(player);
        leave = () => {
          stop?.();
          player?.destroy();
          scans.destroy();
        };
        setFound({ scans, player });
      },
      () => !loading.stop.signal.aborted && setFailed(true),
    );
    return () => {
      loading.stop.abort();
      leave();
      setFound(null);
      setProgress(null);
    };
  }, [url, attempt, session, address]);
  const { scans = null, player = null } = found ?? {};
  return { scans, player, progress, failed, retry: () => setAttempt((n) => n + 1) };
}

/** The numbers of the selected box, and what can be done with its track. */
function About({
  viewer,
  small,
  onRight,
}: {
  viewer: Viewer;
  small: boolean;
  onRight?: () => void;
}) {
  const { player } = viewer;
  useCalm(player);
  const attributes = useMemo(() => player && attributesOfDrive(viewer, player), [viewer, player]);
  useStore(viewer.store, (s) => s.whole);
  const follow = useFollowing(viewer);
  return (
    <Inspector
      belowList={!small}
      onRight={onRight}
      attributes={attributes ?? undefined}
      details={(label) => (
        <>
          <Measures viewer={viewer} label={label} />
          {player && <LabelDetails label={label} player={player} follow={follow} />}
        </>
      )}
      several={player ? () => <TrackActs player={player} follow={null} /> : undefined}
    />
  );
}

/** The list of boxes, with what tells them apart: their size, and how many points show them. */
function Boxes({
  viewer,
  small,
  onOpen,
}: {
  viewer: Viewer;
  small: boolean;
  onOpen: (label: Label) => void;
}) {
  const { player } = viewer;
  useCalm(player);
  const whole = useStore(viewer.store, (s) => s.whole);
  const click = small ? "Tap" : "Click";
  return (
    <LabelList
      describe={(label) => {
        const { size } = viewer.boxOf(label) ?? {};
        if (!size) return label.kind === "cuboid" && player ? "Not in this scan" : "";
        const points = viewer.pointsIn(label);
        return (
          <>
            {size.map((s) => s.toFixed(1)).join(" × ")} m,{" "}
            <span className={cn(!points && "text-bad-ink")}>{plural(points, "point")}</span>
          </>
        );
      }}
      onOpen={onOpen}
      empty={
        whole
          ? `Nothing is labeled yet. ${click} something that stands still. Its box holds for every scan that sees it.`
          : player
            ? `Nothing is labeled yet. ${click} an object in the scan. Its box goes on through the scans after it.`
            : `Nothing is labeled yet. Choose a class, then ${small ? "tap" : "click"} an object in the scan.`
      }
    />
  );
}

/** Renders again in another scan, but not for each one while they play. */
const useCalm = (player: ScanPlayer<Cloud> | null) =>
  useSyncExternalStore(player?.store.subscribe ?? never, () => player?.state.calm ?? 0);
const never = () => () => {};
const NONE = createStore(() => ({ picture: "off" }) as ViewerState);

/** What to do next, and what the views cannot show. */
function Notes({
  viewer,
  small,
  isSelected,
  hasPhoto,
  view,
}: {
  viewer: Viewer;
  small: boolean;
  isSelected: boolean;
  hasPhoto: boolean;
  view: Pane;
}) {
  const hint = useStore(viewer.store, (s) => s.hint);
  const refused = useStore(viewer.store, (s) => s.refused);
  const lost = useStore(viewer.store, (s) => s.lost);
  const draws = useStore(viewer.store, (s) => s.tool === "box");
  let usual = ""; // it would lie on the handles
  if (view === "main" || (view === "camera" && refused)) usual = hint;
  else if (view === "camera" && viewer.isUnseen) usual = "The camera does not see this box";
  else if (view === "camera" && !isSelected)
    usual = draws ? "Tap an object to fit a box" : "Tap a box to select it";
  const following = useStore(viewer.store, (s) => s.following);
  const adding = useStore(viewer.store, (s) => s.adding);
  const whole = useStore(viewer.store, (s) => s.whole);
  const failed = useStore(viewer.player?.store ?? NEVER_FAILS, (s) => s.failed);
  const late = useLate(viewer.player);
  const { total, count: shown } = viewer.cloud;
  const thinned = useMemo(
    () => (total > shown ? `${count(shown)} of ${count(total)} points are shown` : null),
    [total, shown],
  );
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-0",
        small
          ? (isSelected || hasPhoto) && "top-13"
          : isSelected && "right-[clamp(190px,27%,340px)]",
        !small && hasPhoto && "left-[30%]",
      )}
    >
      <Hint
        text={
          lost
            ? "The graphics card stopped for a moment. The view comes back by itself"
            : following !== null
              ? `Looking for it in frame ${following}`
              : adding
                ? "Loading the whole drive"
                : late && !whole
                  ? "Loading the next scan"
                  : usual
        }
        busy={lost || following !== null || adding || (late && !whole)}
        once={view === "main" && !refused}
      />
      {failed && <NotLoaded retry={() => viewer.player?.retry()}>{NOT_LOADED}</NotLoaded>}
      {thinned && (
        <p
          className={cn(
            "absolute left-3 rounded-sm bg-[#131418]/75 px-1.5 text-caption text-white/80",
            small ? "bottom-2" : "top-2", // hints are above there
          )}
        >
          {thinned}
        </p>
      )}
    </div>
  );
}

const NEVER_FAILS = createStore(() => ({ failed: false, waiting: false }) as PlayerState);

/** Whether people wait for a scan, long enough to say so. */
function useLate(player: ScanPlayer<Cloud> | null): boolean {
  const waiting = useStore(player?.store ?? NEVER_FAILS, (s) => s.waiting);
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!waiting) return setLate(false);
    const timer = setTimeout(() => setLate(true), 350);
    return () => clearTimeout(timer);
  }, [waiting]);
  return late;
}
