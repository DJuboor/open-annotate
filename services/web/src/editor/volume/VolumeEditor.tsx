/**
 * Medical images. A CT or an MR is a stack of slices: something that is drawn on a few of them is
 * filled in between, or followed to where it ends. An ultrasound loop plays like a video, and an
 * X-ray is a single picture with real gray values.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { http } from "@/api/client";
import { messageOf, Spinner, toastError } from "@/ui";
import { type Board, type BoardOptions, IMAGE } from "../canvas/board";
import { BoardCorner, BoardTools, useBoard } from "../canvas/Canvas";
import { ShapeActions } from "../canvas/ShapeActions";
import { PEEK, ThumbBar } from "../canvas/Thumb";
import { useClasses, useEditor, useSession } from "../context";
import { EditorFrame, useEditorActions, useSmall } from "../Frame";
import { useSmartSlice } from "../image/SmartSelect";
import { NotLoaded } from "../NotLoaded";
import { Preparing } from "../Preparing";
import {
  Classes,
  Compare,
  Inspector,
  ItemQuestions,
  LabelList,
  Models,
  Relations,
  Suggestions,
  useRight,
} from "../panels";
import { ScanPlayer } from "../pointcloud/playing";
import type { Label } from "../types";
import { framesOf } from "../video/acts";
import { useFrameOfAddress, usePlayer, useWhereSelected } from "../video/context";
import { Keys as LoopKeys } from "../video/Keys";
import { atFrame, attributesAtFrame } from "../video/projection";
import { Scrub } from "../video/Scrub";
import { LabelDetails, whereabouts } from "../video/TrackPanel";
import { Playing } from "../video/timeline/Playing";
import { Timeline } from "../video/timeline/Timeline";
import { Beside } from "./beside";
import { RangeBar, Readout, SliceNumber, WindowKeys, WindowMenu } from "./Controls";
import { useViewer } from "./context";
import { Volume } from "./copy";
import { stackOf } from "./cut";
import { Details, SliceKeys, slicesText, useActs } from "./Details";
import { Follower } from "./follow";
import { GrowTool } from "./grow";
import type { Shift } from "./lead";
import { sizeOfLabel } from "./measures";
import { BesideKeys, Layouts, Panes } from "./Panes";
import { ALL, Letters, PlaneView, SWAPS_WITH } from "./PlaneView";
import { noteOf, onSlice } from "./projection";
import { Rail } from "./Rail";
import { SolidPane, useSolids } from "./SolidPane";
import { Viewer } from "./viewer";
import { WholeSelect } from "./WholeSelect";
import { WholeTool } from "./wholeTool";

const PICTURE: BoardOptions = { straight: true };
const STACK: BoardOptions = { straight: true, hasSlices: true, dragsSelected: true };
/** J, K and L play. */
const LOOP: BoardOptions = {
  keys: { line: "shift+l", keypoints: "shift+k", grow: "shift+g" },
  playKeys: true,
  straight: true,
  hasSlices: true,
  dragsSelected: true,
};

export default function VolumeEditor() {
  const url = useEditor((s) => s.workspace.item.url);
  const isProcessing = useEditor((s) => s.workspace.item.state === "processing");
  const [found, setFound] = useState<{ volume: Volume } | { error: unknown } | null>(null);
  const [tries, setTries] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: trying again starts over
  useEffect(() => {
    if (!url) return;
    const stop = new AbortController();
    setFound(null);
    Volume.open(url, stop.signal).then(
      (volume) => setFound({ volume }),
      (error) => !stop.signal.aborted && setFound({ error }),
    );
    return () => stop.abort();
  }, [url, tries]);
  if (found && "volume" in found) return <Editor volume={found.volume} />;
  return (
    <EditorFrame panel={<ItemQuestions />}>
      <div className="absolute inset-0 bg-black" />
      {isProcessing ? (
        <Preparing />
      ) : found ? (
        <NotLoaded retry={() => setTries(tries + 1)}>
          {messageOf(found.error)} Check your connection, or whether the file still exists.
        </NotLoaded>
      ) : (
        url && <Spinner className="absolute top-3 left-3 text-white/60" />
      )}
    </EditorFrame>
  );
}

/** What shows the scan, and what goes through its slices. A single picture has no player. */
function useScan(volume: Volume) {
  const session = useSession();
  const first = useFrameOfAddress();
  const [scan, setScan] = useState<{
    viewer: Viewer;
    player: ScanPlayer<true> | null;
    follower: Follower;
  } | null>(null);
  useEffect(() => {
    const viewer = new Viewer(volume, session.state.labels.values(), first.frame);
    const player =
      volume.header.slices > 1
        ? new ScanPlayer(viewer.slices, volume.header.fps ? { t: "shift+t" } : {})
        : null;
    const follower = new Follower(session, viewer);
    setScan({ viewer, player, follower });
    if (import.meta.env.DEV) Object.assign(window, { viewer, player, follower });
    const stop = player ? first.follow(player) : () => {};
    return () => {
      stop();
      follower.destroy();
      player?.destroy();
      viewer.destroy();
    };
  }, [session, volume, first]);
  return scan;
}

function Editor({ volume }: { volume: Volume }) {
  const { header } = volume;
  const kind = header.slices < 2 ? "picture" : header.fps ? "loop" : "stack";
  const { board, view } = useBoard(undefined, { picture: PICTURE, stack: STACK, loop: LOOP }[kind]);
  const scan = useScan(volume);
  const { viewer, player } = scan ?? { viewer: null, player: null };
  const classes = useClasses();
  const small = useSmall();
  const { item } = useEditor((s) => s.workspace);
  const [failed, setFailed] = useState(false);
  const [beside, setBeside] = useState<Beside | null>(null);
  const session = useSession();
  const sayLink = useSayLink();

  useEffect(() => {
    if (!board || !viewer) return;
    let beside: Beside | null = null;
    /** The scan that the pointer is on. */
    const seen = () => beside?.viewer ?? viewer;
    const { stage } = board;
    const at = () => Math.max(0, player?.at ?? 0);
    const plane = viewer.plane("slices");
    stage.tall = plane.tall;
    stage.turning = {
      count: header.slices,
      turn: (by) => beside?.turn(by * viewer.down) || player?.step(by * viewer.down),
      shade: (dx, dy) => seen().shade(dx, dy),
      slide: (dx, dy) => !!beside?.slide(dx, dy),
    };
    board.allowed = () => seen().allowed(at());
    const read = (n: number) =>
      kind === "stack"
        ? onSlice(n, header, classes)
        : {
            ...(kind === "loop" ? atFrame(n, classes) : IMAGE),
            note: (kind: string, shape: Parameters<typeof noteOf>[1], id: string) =>
              noteOf(kind, shape, header, classes.get(id)),
          };
    const show = (n: number) => {
      // What smart select looks for is on the slice that was on the screen.
      if (board.state.tool === "smart" && board.tool.busy && !(board.tool instanceof WholeTool)) {
        void board.tool.settle?.();
        board.tool.cancel();
      }
      board.setProjection(read(n));
      stage.redraw("picture");
    };
    const paints = () => board.state.tool === "brush" || board.state.tool === "grow";
    stage.setPicture(
      (ctx, view, size) => {
        const { shades, range } = viewer.state;
        const [x, y] = viewer.state.at;
        const n = Math.max(0, player?.state.frame ?? 0);
        const shown = paints() ? range : null;
        viewer.screen.draw(ctx, size, plane, [x, y, n + 0.5], view, shades, shown);
      },
      header.width,
      header.height,
    );
    board.setProjection(read(viewer.slices.first.frame));
    const { item } = session.state.workspace;
    if (player && kind === "stack" && item.beside?.length) {
      const name = String(item.metadata.series_name ?? item.key.split("/").at(-1));
      const others = item.beside.filter((other) => other.name !== name);
      beside = new Beside(stage, viewer, player, name, others, sayLink, paints, small);
      if (small) stage.turning.aside = (by) => beside?.next(by);
      if (import.meta.env.DEV) Object.assign(window, { beside });
    }
    setBeside(beside);
    if (player) {
      player.onScan = show;
      void player.show();
    } else {
      viewer.slices.scan(0).then(
        () => stage.redraw("picture"),
        () => setFailed(true),
      );
    }
    viewer.slices.start();
    if (!header.color) board.addTool("grow", new GrowTool(board, seen, at));
    const { host } = stage;
    const point = () => {
      player?.pause();
      if (board.pointer) viewer.set({ at: board.pointer });
    };
    host.addEventListener("pointerdown", point);
    // Whoever takes a tool wants to draw, and that goes only in the slices.
    board.onTool = (tool) => tool?.makes.length && viewer.set({ large: "slices" });
    const stops = [
      viewer.store.subscribe((s, before) => {
        if (s.shades !== before.shades || s.range !== before.range || s.arrived !== before.arrived)
          stage.redraw("picture");
      }),
      board.store.subscribe((s, before) => s.tool !== before.tool && stage.redraw("picture")),
    ];
    return () => {
      host.removeEventListener("pointerdown", point);
      for (const stop of stops) stop();
      beside?.destroy();
      board.onTool = null;
      if (player) player.onScan = null;
    };
  }, [board, viewer, player, header, kind, classes, session, sayLink, small]);

  useWhereSelected(player);

  const ready = board && scan;
  const days = Number(item.metadata.days_since_first_scan ?? 0);
  const go = (label: Label) => {
    const frames = player && framesOf(label, player);
    if (frames) player.goto(kind === "stack" ? middleOf(label, header.slices) : frames[0]);
    else board?.reveal([label.id]);
  };
  const { onRight } = useRight(go);
  const describe = (label: Label) => {
    if (kind === "loop" && player) return whereabouts(label, player);
    return sizeOfLabel(label, header, classes) || slicesText(label, header.slices);
  };
  const parts = ready && player ? { viewer: scan.viewer, player, follower: scan.follower } : null;
  const at = () => Math.max(0, player?.at ?? 0);
  const about = ready && (
    <About
      {...{ board, beside, kind, small, onRight }}
      viewer={scan.viewer}
      player={player}
      follower={scan.follower}
    />
  );
  return (
    <EditorFrame
      thumb={
        ready
          ? (openPanel) => (
              <WithActs parts={kind === "stack" ? parts : null}>
                {(acts) => (
                  <ThumbBar board={board} onDetails={openPanel} acts={acts} onRight={onRight} />
                )}
              </WithActs>
            )
          : undefined
      }
      peek={classes.size ? PEEK : undefined}
      tools={board && <BoardTools board={board} />}
      bar={
        ready && (
          <>
            {beside ? (
              <>
                <Layouts beside={beside} />
                <WindowMenus beside={beside} board={board} at={at} />
              </>
            ) : (
              <WindowMenu viewer={scan.viewer} board={board} at={at} />
            )}
            <BoardCorner board={board} />
          </>
        )
      }
      panel={
        <>
          {small && about && <div className="in-data-[size=peek]:hidden">{about}</div>}
          <Suggestions />
          <Models
            look="button"
            finder={null}
            place={player ? () => ({ frame: player.at }) : undefined}
          />
          <Compare />
          <ItemQuestions />
          {!small && <Classes />}
          <Relations />
          <LabelList
            describe={describe}
            onPick={(label) => board?.show(label.id) || go(label)}
            onOpen={go}
            empty={
              kind === "stack"
                ? "Nothing is marked yet. Choose a class and draw it on a few slices. Those in between are filled in."
                : "Nothing is marked yet. Choose a class, then draw on the picture."
            }
          />
          {small ? <Classes /> : about}
        </>
      }
      play={kind === "loop" && player && <Playing player={player} />}
      bottom={
        kind === "loop" &&
        player &&
        (small ? <Scrub player={player} /> : <Timeline player={player} />)
      }
    >
      <div
        role="group"
        aria-label={item.key}
        className="absolute inset-0 flex bg-black [--stage:#000]"
      >
        <div className="@container relative min-w-0 flex-1 overflow-hidden">
          {view}
          {ready && (
            <>
              {beside && parts ? (
                <>
                  <Panes {...{ beside, board, at, small, days }} player={parts.player} />
                  <BesideKeys beside={beside} />
                  <KeysOfSeen beside={beside} board={board} at={at} />
                </>
              ) : (
                <>
                  <Letters
                    across={header.letters && [header.letters.left, header.letters.right]}
                    down={header.letters && [header.letters.top, header.letters.bottom]}
                  />
                  <Readout viewer={scan.viewer} board={board} player={player}>
                    {small && <WindowMenu viewer={scan.viewer} board={board} at={at} onPicture />}
                    <RangeBar viewer={scan.viewer} board={board} at={at} />
                  </Readout>
                  {player && kind === "stack" && <SliceNumber player={player} days={days} />}
                  <WindowKeys viewer={scan.viewer} board={board} at={at} />
                </>
              )}
              {player && kind === "stack" && !small && (
                <Large viewer={scan.viewer} player={player} />
              )}
              <WithActs parts={kind === "stack" ? parts : null}>{() => null}</WithActs>
              {kind === "stack" ? (
                <WholeSelect board={board} {...scan}>
                  <SmartSlice board={board} scan={scan} beside={beside} id={item.id} />
                </WholeSelect>
              ) : (
                <SmartSlice board={board} scan={scan} beside={beside} id={item.id} />
              )}
              {player && <Loading player={player} />}
              {parts && kind === "stack" && (
                <SliceKeys
                  {...parts}
                  nudge={(dx, dy) => board.nudge(dx, dy)}
                  onLarge={small || beside ? null : () => swap(scan.viewer)}
                />
              )}
              {kind === "loop" && player && (
                <LoopKeys board={board} player={player} follower={null} />
              )}
            </>
          )}
          {failed && <NotLoaded>This scan could not be loaded. Check your connection.</NotLoaded>}
        </div>
        {parts && kind === "stack" && <Rail viewer={parts.viewer} player={parts.player} />}
        {parts && kind === "stack" && !small && (
          <OtherPlanes viewer={parts.viewer} player={parts.player} beside={beside} />
        )}
      </div>
    </EditorFrame>
  );
}

/** The slice in the middle of the largest part of a label. */
function middleOf(label: Label, count: number): number {
  const slices = [...stackOf(label.data as never, count).keys()].sort((a, b) => a - b);
  return slices[Math.floor(slices.length / 2)] ?? 0;
}

/** Another plane instead of the slices, and back to them. */
function swap(viewer: Viewer): void {
  if (!viewer.screen.hasPlanes) return;
  const { large } = viewer.state;
  viewer.set({ large: large === "slices" ? SWAPS_WITH : "slices" });
}

/** Hooks need the player, which comes a moment later than the frame around the editor. */
function WithActs({
  parts,
  children,
}: {
  parts: Parameters<typeof useActs>[0] | null;
  children: (acts: ReturnType<typeof useActs> | undefined) => React.ReactNode;
}) {
  return parts ? <Acting parts={parts}>{children}</Acting> : children(undefined);
}
function Acting({
  parts,
  children,
}: {
  parts: Parameters<typeof useActs>[0];
  children: (acts: ReturnType<typeof useActs>) => React.ReactNode;
}) {
  return children(useActs(parts));
}

/** The plane that is large instead of the slices, over them. Drawing goes on in the slices. */
function Large({ viewer, player }: { viewer: Viewer; player: ScanPlayer<true> }) {
  const large = useViewer(viewer, (s) => s.large);
  if (large === "slices") return null;
  return (
    <PlaneView
      key={large}
      viewer={viewer}
      player={player}
      name={large}
      className="absolute! inset-0 z-20"
    >
      <p className="pointer-events-none absolute top-6 left-2.5 text-caption text-white/55">
        Only to look. Press Z to draw in the slices
      </p>
    </PlaneView>
  );
}

/** The gray values of what is shown, where they are not at each picture. */
function WindowMenus({ beside, board, at }: { beside: Beside; board: Board; at: () => number }) {
  const { layout, series, chosen } = useStore(beside.store);
  if (layout === "beside") return null;
  const shown = layout === "over" ? [series[0]!, series[chosen]!] : [series[chosen]!];
  return shown.map(
    ({ name, viewer }) =>
      viewer && (
        <WindowMenu
          key={name}
          of={name}
          isNamed={shown.length > 1}
          viewer={viewer}
          board={board}
          at={at}
        />
      ),
  );
}

function KeysOfSeen({ beside, board, at }: { beside: Beside; board: Board; at: () => number }) {
  useStore(beside.store);
  return <WindowKeys key={beside.active} viewer={beside.viewer} board={board} at={at} />;
}

/** Keeps which place in another scan is the same, for everybody who opens this one. */
function useSayLink() {
  const session = useSession();
  const isTrial = !!useEditorActions().trial;
  return useCallback(
    (name: string, shift: Shift | null) => {
      if (isTrial) return;
      const { id } = session.state.workspace.task;
      http
        .PUT("/tasks/{task_id}/beside", {
          params: { path: { task_id: id } },
          body: { name, shift: shift && [...shift] },
        })
        .catch(toastError);
    },
    [session, isTrial],
  );
}

/** The labeled scan from two other sides. Beside other scans there is no room for them. */
function OtherPlanes(
  props: { beside: Beside | null } & { viewer: Viewer; player: ScanPlayer<true> },
) {
  return props.beside ? <UnlessBeside {...props} beside={props.beside} /> : <Planes {...props} />;
}
function UnlessBeside({
  beside,
  ...props
}: {
  beside: Beside;
  viewer: Viewer;
  player: ScanPlayer<true>;
}) {
  const layout = useStore(beside.store, (s) => s.layout);
  return layout === "beside" ? null : <Planes {...props} />;
}

function Planes({ viewer, player }: { viewer: Viewer; player: ScanPlayer<true> }) {
  const large = useViewer(viewer, (s) => s.large);
  const isShown = useViewer(viewer, (s) => s.hasPlanes);
  const hasSolids = useSolids();
  if (!isShown || !viewer.screen.hasPlanes) return null;
  return (
    <div className="flex w-[27%] min-w-40 max-w-96 shrink-0 flex-col gap-px border-white/12 border-l bg-white/12">
      {ALL.filter((name) => name !== large).map((name) => (
        <PlaneView key={name} viewer={viewer} player={player} name={name} className="flex-1" />
      ))}
      {hasSolids && <SolidPane viewer={viewer} className="flex-1" />}
    </div>
  );
}

function About({
  board,
  viewer,
  player,
  follower,
  beside,
  kind,
  small,
  onRight,
}: {
  board: Board;
  viewer: Viewer;
  player: ScanPlayer<true> | null;
  follower: Follower;
  beside: Beside | null;
  kind: "picture" | "stack" | "loop";
  small: boolean;
  onRight?: () => void;
}) {
  const classes = useClasses();
  if (!player)
    return (
      <Inspector
        keys="alt"
        belowList={!small}
        onRight={onRight}
        details={(label) => (
          <p className="num text-caption text-ink-3">
            {sizeOfLabel(label, viewer.header, classes)}
          </p>
        )}
        actions={<ShapeActions board={board} />}
      />
    );
  return <AtSlice {...{ viewer, player, follower, beside, kind, small, onRight }} />;
}

function AtSlice({
  viewer,
  player,
  follower,
  beside,
  kind,
  small,
  onRight,
}: {
  viewer: Viewer;
  player: ScanPlayer<true>;
  follower: Follower;
  beside: Beside | null;
  kind: "picture" | "stack" | "loop";
  small: boolean;
  onRight?: () => void;
}) {
  usePlayer(player, (s) => s.calm);
  const attributes = useMemo(() => attributesAtFrame(player), [player]);
  return (
    <Inspector
      belowList={!small}
      onRight={onRight}
      attributes={attributes}
      details={(label) =>
        kind === "loop" ? (
          <LabelDetails label={label} player={player} follow={null} />
        ) : (
          <Details {...{ label, viewer, player, follower, beside }} />
        )
      }
    />
  );
}

/**
 * Smart select looks at the slice as it is on the screen, in the grays that people chose. It is a
 * component, because it changes with every slice, and the editor around it does not.
 */
function SmartSlice({
  board,
  scan,
  beside,
  id,
}: {
  board: Board;
  beside: Beside | null;
  scan: NonNullable<ReturnType<typeof useScan>>;
  id: string;
}) {
  const [place, setPlace] = useState("");
  /** Between two clicks for one thing it looks at the same scan, also when the pointer leaves it. */
  const seen = useRef<Viewer>(scan.viewer);
  useEffect(() => {
    const { viewer, player } = scan;
    const tell = () => {
      if (!board.tool.busy) seen.current = beside?.viewer ?? viewer;
      const { center, width, inverted } = seen.current.state.shades;
      const n = Math.max(0, player?.state.frame ?? 0);
      const which = beside
        ? ` ${beside.state.series.findIndex((s) => s.viewer === seen.current)}`
        : "";
      setPlace(`${id} ${n} ${center.toFixed(2)} ${width.toFixed(2)} ${inverted}${which}`);
    };
    tell();
    const stops = [viewer, player, beside, ...(beside ? [board] : [])].map((part) =>
      part?.store.subscribe(tell),
    );
    return () => {
      for (const stop of stops) stop?.();
    };
  }, [scan, id, beside, board]);
  return useSmartSlice(board, place, () => {
    const source = seen.current.picture(Math.max(0, scan.player?.at ?? 0));
    return source && { key: place, source, width: source.width, height: source.height };
  });
}

function Loading({ player }: { player: ScanPlayer<true> }) {
  const failed = usePlayer(player, (s) => s.failed);
  const waiting = usePlayer(player, (s) => s.waiting);
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!waiting) return setLate(false);
    const timer = setTimeout(() => setLate(true), 350);
    return () => clearTimeout(timer);
  }, [waiting]);
  if (failed)
    return (
      <NotLoaded retry={() => player.retry()}>
        This slice could not be loaded. Check your connection, or whether the file still exists.
      </NotLoaded>
    );
  return late ? <Spinner className="absolute top-3 right-3 text-white/60" /> : null;
}
