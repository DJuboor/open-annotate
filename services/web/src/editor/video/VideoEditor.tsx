/** Follows objects through a video and marks moments in it. */
import { useEffect, useMemo, useState } from "react";
import { http } from "@/api/client";
import { clock } from "@/lib/format";
import { markable } from "@/lib/labels";
import { Spinner } from "@/ui";
import type { BoardOptions } from "../canvas/board";
import { BoardCorner, BoardTools, useBoard } from "../canvas/Canvas";
import { Light } from "../canvas/Light";
import { PEEK, ThumbBar } from "../canvas/Thumb";
import { useClasses, useEditor, useNumbers, useSession } from "../context";
import { Divider, EditorFrame, useSmall } from "../Frame";
import { RestCard, useFindRest, useIsFinding, useRestHelp } from "../image/FindRest";
import { useSegmenter } from "../image/SmartSelect";
import { NotLoaded } from "../NotLoaded";
import { Preparing } from "../Preparing";
import { Compare, ItemQuestions, Marks, Models, Suggestions, useFinder, useRight } from "../panels";
import { useSightOn } from "../review/hooks";
import type { Label } from "../types";
import { framesOf, frameToJudge, here, inTime } from "./acts";
import { useFrameOfAddress, usePlayer, useWhereSelected } from "./context";
import { Following, FollowKey, FollowSwitch } from "./follow/Following";
import { useFollower } from "./follow/useFollower";
import { Keys } from "./Keys";
import { MomentBar } from "./MomentBar";
import { Details, useActs, VideoNext } from "./Next";
import { Player } from "./player";
import { atFrame } from "./projection";
import { Scrub } from "./Scrub";
import { StretchBar } from "./StretchBar";
import { Playing } from "./timeline/Playing";
import { Timeline } from "./timeline/Timeline";

const OPTIONS: BoardOptions = {
  keys: { line: "shift+l", keypoints: "shift+k" }, // J, K and L play
  playKeys: true,
  dragsSelected: true,
};

export default function VideoEditor() {
  const { url, fps, frame_count, state } = useEditor((s) => s.workspace.item);
  if (url && fps && frame_count) return <Editor url={url} fps={fps} count={frame_count} />;
  return <EditorFrame panel={<ItemQuestions />}>{state !== "failed" && <Preparing />}</EditorFrame>;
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
  const { width, height } = useEditor((s) => s.workspace.item);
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
    if (player.state.frame < 0) {
      // What somebody draws before the first frame is there belongs to that frame too.
      board.setProjection(atFrame(player.at, classes));
      if (width && height) board.stage.setPicture(null, width, height);
    }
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
  }, [board, player, classes, width, height, rest]);

  useWhereSelected(player);
  usePlayedClip(player);
  useSightOn(player && board, ({ labels }) => {
    const read = (frame: number) => atFrame(frame, classes);
    const frame = frameToJudge(labels, player!, read);
    if (frame === null) return undefined;
    player!.goto(frame);
    return read(frame);
  });

  // Moments are not drawn on the picture.
  const active = useEditor((s) => s.activeClass);
  const onlyMoments = classes.get(active ?? "")?.kinds.every((k) => k === "segment") ?? false;
  useEffect(() => {
    if (onlyMoments) board?.pickTool("select");
  }, [board, onlyMoments]);

  const hasMarks = useEditor((s) => markable(s.workspace.label_schema).length > 0);
  const small = useSmall();
  const finder = useFinder();
  const numbers = useNumbers();
  const labels = useEditor((s) => s.labels);
  const order = useMemo(
    () =>
      player &&
      inTime(
        [...numbers.keys()].flatMap((id) => labels.get(id) ?? []),
        player,
      ),
    [labels, numbers, player],
  );
  const acts = useActs(player, follower, rest);
  const show = (label: Label) => {
    const frames = player && framesOf(label, player);
    if (frames) player.goto(frames[0]);
  };
  const { onRight, onCheck } = useRight(
    show,
    () => !!board?.takesEnter,
    (labels) => (player ? inTime(labels.values(), player) : labels.values()),
  );
  const models = (
    <Models
      finder={finder}
      helps={[useRestHelp(rest)]}
      place={player ? () => ({ frame: player.at }) : undefined}
      picture={player ? () => atFrame(player.at, classes) : undefined}
    />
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
                    instead={
                      onlyMoments &&
                      !readOnly && (
                        <>
                          {models}
                          <MomentBar player={player} />
                        </>
                      )
                    }
                  >
                    {models}
                  </ThumbBar>
                )}
              </>
            )
          : undefined
      }
      peek={hasMarks ? PEEK : ASKED}
      tools={
        board &&
        hasMarks && (
          <>
            {board.draws && (
              <>
                <BoardTools board={board} />
                <Divider />
              </>
            )}
            {models}
          </>
        )
      }
      play={player && <Playing player={player} />}
      next={
        board &&
        player &&
        hasMarks &&
        (card || (
          <VideoNext
            {...{ board, player, follower, finder, acts, onlyMoments, onRight, onCheck }}
          />
        ))
      }
      corner={
        board && (
          <BoardCorner board={board}>
            <Light stage={board.stage} />
          </BoardCorner>
        )
      }
      panel={
        player &&
        order && (
          <>
            {small && <Suggestions finder={finder} onCheck={onCheck} />}
            {small && <Details player={player} />}
            <Compare />
            <Marks
              order={order}
              describe={(label) => label.kind === "segment" && label.data.text}
              note={(label) => {
                const frames = framesOf(label, player);
                return frames && clock((frames[0] * 1000) / fps + 0.001);
              }}
              onPick={(label) => board?.show(label.id) || show(label)}
              onOpen={show}
            />
            <ItemQuestions />
          </>
        )
      }
      bottom={
        player &&
        (small ? (
          <Scrub player={player} follower={follower} />
        ) : (
          <Timeline player={player} head={follower && <FollowSwitch follower={follower} />} />
        ))
      }
    >
      {view}
      {small && follower && !isFinding && (
        <div className="-translate-x-1/2 absolute top-3 left-1/2 z-10 flex max-w-[94%] items-center gap-2 rounded-lg bg-raised py-1 pr-1 pl-3.5 shadow-pop empty:hidden">
          <Following follower={follower} />
        </div>
      )}
      {follower && <FollowKey follower={follower} />}
      {small && player && <StretchBar player={player} />}
      {player && <Loading player={player} />}
      {player && board && <Keys board={board} player={player} follower={follower} />}
    </EditorFrame>
  );
}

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
