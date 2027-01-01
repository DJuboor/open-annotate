/** Follows objects through a video and marks moments in it. */
import { History, ScanSearch, WandSparkles } from "lucide-react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { http } from "@/api/client";
import { markable } from "@/lib/labels";
import { useMedia } from "@/lib/media";
import { type MenuEntry, Spinner } from "@/ui";
import type { BoardOptions } from "../canvas/board";
import { BoardBar, BoardTools, useBoard } from "../canvas/Canvas";
import { Light } from "../canvas/Light";
import { usePicture } from "../canvas/picture";
import { FloatingBar, PEEK, ThumbBar } from "../canvas/Thumb";
import type { RestTool } from "../canvas/tools/rest";
import { useClasses, useEditor, useSession } from "../context";
import { EditorFrame, PanelHint, useSmall } from "../Frame";
import { RestButton, RestCard, useFindRest, useIsFinding } from "../image/FindRest";
import { useSegmenter } from "../image/SmartSelect";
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
import { ACTS, framesOf, here } from "./acts";
import { useFrameOfAddress, usePlayer, useWhereSelected } from "./context";
import { Following, FollowKey, FollowSwitch } from "./follow/Following";
import type { Follower } from "./follow/follower";
import { useFollower } from "./follow/useFollower";
import { Keys } from "./Keys";
import { MomentBar } from "./MomentBar";
import { Player } from "./player";
import { atFrame, attributesAtFrame } from "./projection";
import { Scrub } from "./Scrub";
import { StretchBar } from "./StretchBar";
import { type Follows, LabelDetails, TrackActs, whereabouts } from "./TrackPanel";
import { Timeline } from "./timeline/Timeline";

const OPTIONS: BoardOptions = {
  keys: { line: "shift+l", keypoints: "shift+k" }, // J, K and L play
  playKeys: true,
  dragsSelected: true,
};

export default function VideoEditor() {
  const { url, fps, frame_count, state } = useEditor((s) => s.workspace.item);
  if (url && fps && frame_count) return <Editor url={url} fps={fps} count={frame_count} />;
  return (
    <EditorFrame panel={<ItemQuestions />}>
      {state !== "failed" && (
        <p className="absolute inset-x-0 top-1/3 text-center text-ink-2">
          The server is still getting this video ready. Open it again in a moment.
        </p>
      )}
    </EditorFrame>
  );
}

/** The player, and the frame in the address: a link leads to the same picture. */
function useVideo(url: string, fps: number, count: number): Player | null {
  const session = useSession();
  const first = useFrameOfAddress();
  const [player, setPlayer] = useState<Player | null>(null);
  useEffect(() => {
    const { task } = session.state.workspace;
    const renew = async () => {
      const { data } = await http.GET("/tasks/{task_id}", {
        params: { path: { task_id: task.id }, query: { stage: session.stage } },
      });
      return data?.item.url ?? null;
    };
    const made = new Player(url, fps, count, first.frame, renew);
    setPlayer(made);
    if (import.meta.env.DEV) Object.assign(window, { player: made });
    const stop = first.follow(made);
    return () => {
      stop();
      made.destroy();
    };
  }, [session, url, fps, count, first]);
  return player;
}

function Editor({ url, fps, count }: { url: string; fps: number; count: number }) {
  const classes = useClasses();
  const player = useVideo(url, fps, count);
  const { board, view } = useBoard(undefined, OPTIONS);
  const { width, height, thumb_url } = useEditor((s) => s.workspace.item);
  const poster = usePicture(thumb_url ?? null);
  const follower = useFollower(player);
  const readOnly = useEditor((s) => s.readOnly);
  const itemId = useEditor((s) => s.workspace.item.id);
  const session = useSession();

  const look = useMemo(
    () =>
      board && player && width && height
        ? () => {
            player.pause();
            const { frame } = player.state;
            const source = new OffscreenCanvas(width, height);
            const picture = board.stage.source;
            if (frame < 0 || !picture || typeof picture === "function") return null;
            source.getContext("2d")!.drawImage(picture, 0, 0, width, height);
            return { key: `${itemId} ${frame}`, source, width, height, frame };
          }
        : null,
    [board, player, width, height, itemId],
  );
  const rest = useFindRest(board, look, useSegmenter());
  const isFinding = useIsFinding(rest);

  useEffect(() => {
    if (!board || !player) return;
    if (width && height && player.state.frame < 0)
      board.stage.setPicture(poster?.image ?? null, width, height);
    player.onFrame = (frame, picture) => {
      // What was found belongs to the frame that was on screen.
      if (rest?.busy && frame !== player.state.frame) rest.keep(false);
      const { videoWidth, videoHeight } = player.video;
      board.stage.setPicture(picture, width || videoWidth, height || videoHeight);
      board.setProjection(atFrame(frame, classes));
    };
    // Some browsers play only what is part of the page.
    player.video.className = "pointer-events-none absolute bottom-0 left-0 size-px opacity-0";
    player.video.ariaHidden = "true";
    board.stage.host.after(player.video);
    // What is drawn belongs to the frame on screen, so that frame has to stay.
    const { host } = board.stage;
    const pause = () => player.pause();
    host.addEventListener("pointerdown", pause, { capture: true });
    return () => {
      player.onFrame = null;
      host.removeEventListener("pointerdown", pause, { capture: true });
    };
  }, [board, player, classes, width, height, poster, rest]);

  useWhereSelected(player);
  usePlayedClip(player);

  // Moments are not drawn on the picture.
  const active = useEditor((s) => s.activeClass);
  const onlyMoments = classes.get(active ?? "")?.kinds.every((k) => k === "segment") ?? false;
  useEffect(() => {
    if (onlyMoments) board?.pickTool("select");
  }, [board, onlyMoments]);

  const hasMarks = useEditor((s) => markable(s.workspace.label_schema).length > 0);
  const small = useSmall();
  /** The bar of the timeline has no room to say how far the following is. */
  const isNarrow = useMedia("(max-width: 1365.98px)") || small;
  const acts = useActs(player, follower, rest);
  const show = (label: Label) => {
    const frames = player && framesOf(label, player);
    if (frames) player.goto(frames[0]);
  };
  const onRight = useRight(show, () => !!board?.takesEnter);
  const about = player && (
    <Selected player={player} follower={follower} small={small} onRight={onRight} />
  );

  const card = board && player && rest && isFinding && (
    <RestCard
      board={board}
      tool={rest}
      follow={
        follower && player.at < player.count - 1
          ? (ids) => {
              session.select(ids);
              follower.run(here(session, player), 1);
            }
          : undefined
      }
    />
  );

  return (
    <EditorFrame
      thumb={
        board && player
          ? (openPanel) => (
              <>
                {card}
                {hasMarks && !card && (
                  <ThumbBar
                    board={board}
                    onDetails={openPanel}
                    look={<Light stage={board.stage} />}
                    acts={acts}
                    onRight={onRight}
                    instead={onlyMoments && !readOnly && <MomentBar player={player} />}
                  >
                    <RestButton tool={rest} />
                  </ThumbBar>
                )}
              </>
            )
          : undefined
      }
      peek={hasMarks ? PEEK : ASKED}
      tools={
        board && (
          <BoardTools board={board}>
            <RestButton tool={rest} />
          </BoardTools>
        )
      }
      bar={
        board && (
          <BoardBar board={board}>
            <Light stage={board.stage} />
          </BoardBar>
        )
      }
      panel={
        player && (
          <>
            {small && about && <div className="in-data-[size=peek]:hidden">{about}</div>}
            <Suggestions
              place={() => ({ frame: player.at })}
              picture={() => atFrame(player.at, classes)}
            />
            <Compare />
            <ItemQuestions />
            {!small && <Classes />}
            {onlyMoments && !small && (
              <PanelHint>
                Press I where it starts and O where it ends, or drag in its row.
              </PanelHint>
            )}
            <Relations />
            <LabelList
              describe={(label) => whereabouts(label, player)}
              onPick={(label) => board?.show(label.id) || show(label)}
              onOpen={show}
              empty={
                onlyMoments
                  ? small
                    ? "Nothing is labeled yet. Tap Starts here where something begins."
                    : "Nothing is labeled yet."
                  : follower?.engine
                    ? "Nothing is labeled yet. Choose a class, then draw on the picture. While Follow what I draw is on, the label stays on its object in the frames that come."
                    : "Nothing is labeled yet. Choose a class, then draw on the picture. Move the label wherever it no longer fits, and it moves evenly in between."
              }
            />
            {small ? <Classes /> : about}
          </>
        )
      }
      bottom={
        player &&
        (small ? (
          <Scrub player={player} follower={follower} />
        ) : (
          <Timeline player={player}>
            {follower && !isNarrow && <Following follower={follower} floats={false} />}
            {follower && <FollowSwitch follower={follower} />}
          </Timeline>
        ))
      }
    >
      {view}
      {board && !isFinding && <FloatingBar board={board} acts={acts} onRight={onRight} />}
      {!small && card}
      {follower && isNarrow && !isFinding && <Following follower={follower} floats />}
      {follower && <FollowKey follower={follower} />}
      {player && <StretchBar player={player} />}
      {player && <Loading player={player} />}
      {player && board && <Keys board={board} player={player} follower={follower} />}
    </EditorFrame>
  );
}

/** The buttons for following, in the panel. */
const inVideo = (follower: Follower): Follows => ({
  busy: false,
  hint: "Keeps it on its object in the frames after this one",
  can: (at) => follower.can(at, 1),
  run: (at) => follower.run(at, 1),
  back: {
    can: (at) => follower.can(at, -1),
    run: (at) => follower.run(at, -1),
  },
});

/** What can be done with the selected tracks here, for a menu. The panel has it as buttons. */
function useActs(
  player: Player | null,
  follower: Follower | null,
  rest: RestTool | null,
): MenuEntry[] {
  const session = useSession();
  useEditor((s) => s.selected);
  useEditor((s) => s.labels);
  useSyncExternalStore(player?.store.subscribe ?? never, () => player?.state.calm ?? -1);
  if (!player) return [];
  const at = here(session, player);
  if (!at.tracks.length) return [];
  return [
    ...ACTS.filter((act) => act.can(at)).map((act) => ({
      label: act.label(at),
      icon: act.icon,
      keys: act.keys,
      onSelect: () => act.run(at),
    })),
    !!follower?.can(at, 1) && {
      label: "Follow from here",
      icon: WandSparkles,
      keys: "a",
      onSelect: () => follower.run(at, 1),
    },
    !!follower?.can(at, -1) && {
      label: "Follow back from here",
      icon: History,
      keys: "shift+a",
      onSelect: () => follower.run(at, -1),
    },
    !!rest && {
      label: "Find the rest",
      icon: ScanSearch,
      keys: "shift+j",
      onSelect: () => void rest.start(),
    },
  ];
}
const never = () => () => {};

const ASKED = 200; // pixels of the panel on a phone that show a question with its answers
const CLIP = 60; // seconds

/** A short clip that is only asked about plays by itself, again and again, as in a feed. */
function usePlayedClip(player: Player | null) {
  const schema = useEditor((s) => s.workspace.label_schema);
  const readOnly = useEditor((s) => s.readOnly);
  const isClip = !!player && !markable(schema).length && player.count / player.fps <= CLIP;
  useEffect(() => {
    if (!player || !isClip) return;
    player.set({ loop: { from: 0, to: player.count - 1, about: null } });
    // Not from a frame that a link points to.
    if (!readOnly && player.at === 0) player.play();
  }, [player, isClip, readOnly]);
}

function Selected({
  player,
  follower,
  small,
  onRight,
}: {
  player: Player;
  follower: Follower | null;
  small: boolean;
  onRight?: () => void;
}) {
  // Attributes may be different in every frame.
  usePlayer(player, (s) => s.calm);
  const attributes = useMemo(() => attributesAtFrame(player), [player]);
  const follow = useMemo(() => follower && inVideo(follower), [follower]);
  return (
    <Inspector
      belowList={!small}
      onRight={onRight}
      attributes={attributes}
      details={(label) => <LabelDetails label={label} player={player} follow={follow} />}
      several={() => <TrackActs player={player} follow={follow} />}
    />
  );
}

function Loading({ player }: { player: Player }) {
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
        This video could not be loaded. Check your connection, or whether the file still exists.
      </NotLoaded>
    );
  return late ? <Spinner className="absolute top-3 left-3 text-ink-3" /> : null;
}
