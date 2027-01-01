/** Labels on an image: boxes, outlines, lines, keypoints and masks, and questions about it. */
import { useEffect, useMemo } from "react";
import { plural } from "@/lib/format";
import { Spinner } from "@/ui";
import { IMAGE } from "../canvas/board";
import { BoardBar, BoardTools, useBoard } from "../canvas/Canvas";
import { formOf } from "../canvas/draw";
import type { Shape } from "../canvas/geometry";
import { Light } from "../canvas/Light";
import { OneByOne, OneByOneButton } from "../canvas/OneByOne";
import { usePicture } from "../canvas/picture";
import { ShapeActions } from "../canvas/ShapeActions";
import { FloatingBar, PEEK, ThumbBar } from "../canvas/Thumb";
import { partOf } from "../canvas/tools/smart/segmenter";
import { useEditor, useSession, useWritten } from "../context";
import { EditorFrame, useSmall } from "../Frame";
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
import { TableDock, useTable } from "../table/TableDock";
import type { Label, Payloads } from "../types";
import { RestButton, RestCard, useFindRest, useIsFinding } from "./FindRest";
import { GapsLeft, GapsSwitch } from "./GapsSwitch";
import { subjectIn, useLevels } from "./large";
import { Overview } from "./Overview";
import { Ruler } from "./ruler";
import { subjectOf, useSegmenter, useSmartSelect } from "./SmartSelect";
import { Whereabouts } from "./Whereabouts";

/** What every browser can show as it is. */
const SHOWN = /^image\/(jpeg|png|webp|gif|avif|bmp)$/;

export default function ImageEditor() {
  const { board, view } = useBoard(IMAGE);
  const session = useSession();
  const item = useEditor((s) => s.workspace.item);
  const hasClasses = useEditor((s) => !!s.workspace.label_schema.classes?.length);
  const levels = useLevels(board);
  const isLarge = !!item.levels_url;
  // A browser would load gigabytes of a TIFF only to find that it cannot show it.
  const isProcessing = item.state === "processing";
  const canShow = !isLarge && !(isProcessing && !SHOWN.test(item.media_type));
  const small = usePicture(canShow ? (item.url ?? null) : null);
  const picture = isLarge ? levels : small;
  const preview = usePicture(item.thumb_url ?? null);
  const segmenter = useSegmenter();
  const subject = useMemo(() => {
    if (board && levels) return subjectIn(item.id, levels, board);
    return small ? subjectOf(item, small) : null;
  }, [board, levels, small, item]);
  const seen = subject?.seen;
  const readable = !!levels || !!small?.readable;
  const smart = useSmartSelect(board, subject, readable, segmenter);
  const look = useMemo(() => (subject && readable ? () => subject : null), [subject, readable]);
  const rest = useFindRest(board, look, segmenter);
  const isFinding = useIsFinding(rest);
  const width = item.width || small?.image.naturalWidth || 0;
  const height = item.height || small?.image.naturalHeight || 0;
  const ruler = useMemo(
    () => (item.ground && width && height ? new Ruler(item.ground, width, height) : null),
    [item.ground, width, height],
  );
  // Without a picture there is nothing to draw on. The bar at the top says why.
  const canDraw = item.state !== "failed";

  useEffect(() => {
    if (board && width && height)
      board.stage.setPicture(levels?.paint ?? (small ?? preview)?.image ?? null, width, height);
  }, [board, levels, small, preview, width, height]);

  const written = useWritten();
  const reveal = (label: Label) => board?.reveal([label.id]);
  const onRight = useRight(reveal, () => !!board?.takesEnter);
  const isPhone = useSmall();
  const { cells, label: table } = useTable(board);
  const oneByOne = useEditor((s) => s.oneByOne);
  const about = !oneByOne && (
    <Inspector
      keys="alt"
      onRight={onRight}
      belowList={!isPhone}
      details={(label) => <Size label={label} ruler={ruler} />}
      actions={board && <ShapeActions board={board} />}
    />
  );

  return (
    <EditorFrame
      thumb={
        board && canDraw
          ? () =>
              oneByOne ? (
                <OneByOne board={board} />
              ) : rest && isFinding ? (
                <RestCard board={board} tool={rest} />
              ) : (
                <ThumbBar
                  board={board}
                  onRight={onRight}
                  onDetails={() => session.store.setState({ oneByOne: true })}
                  look={
                    <>
                      <GapsSwitch board={board} />
                      <Light stage={board.stage} />
                    </>
                  }
                >
                  <RestButton tool={rest} />
                  <OneByOneButton board={board} />
                </ThumbBar>
              )
          : undefined
      }
      peek={hasClasses ? PEEK : undefined}
      tools={
        board &&
        canDraw && (
          <BoardTools board={board}>
            <RestButton tool={rest} />
            <OneByOneButton board={board} />
          </BoardTools>
        )
      }
      bar={
        board &&
        canDraw && (
          <BoardBar board={board}>
            <GapsSwitch board={board} />
            <Light stage={board.stage} />
          </BoardBar>
        )
      }
      bottom={
        board &&
        cells &&
        table &&
        !oneByOne && <TableDock key={table.id} board={board} cells={cells} label={table} />
      }
      panel={
        <>
          {isPhone && about && <div className="in-data-[size=peek]:hidden">{about}</div>}
          <Suggestions part={seen && (() => partOf(seen()))} />
          <Compare />
          <ItemQuestions />
          {!isPhone && <Classes digits={!oneByOne} />}
          <Relations />
          <LabelList
            describe={(label) => written(label) || sizeOf(label, ruler)}
            onPick={(label) => board?.show(label.id)}
            onOpen={reveal}
            empty="Nothing is labeled yet. Choose a class, then draw on the picture."
          />
          {isPhone ? <Classes /> : about}
        </>
      }
    >
      <div className={canDraw ? "contents" : "hidden"}>{view}</div>
      {board && canDraw && !oneByOne && !isFinding && (
        <FloatingBar board={board} onRight={onRight} />
      )}
      {board && canDraw && oneByOne && !isPhone && <OneByOne board={board} />}
      {board && rest && isFinding && !isPhone && <RestCard board={board} tool={rest} />}
      {board && canDraw && (
        <div className="absolute top-3 right-3 flex flex-col items-end gap-2 max-md:top-auto max-md:bottom-3 max-md:flex-col-reverse">
          {levels && <Overview board={board} levels={levels} />}
          <GapsLeft board={board} />
        </div>
      )}
      {board && canDraw && ruler && <Whereabouts board={board} ruler={ruler} />}
      {smart}
      {picture === undefined && canDraw && <Spinner className="absolute top-3 left-3 text-ink-3" />}
      {picture === null && canDraw && (
        <NotLoaded>
          This picture could not be loaded. Check your connection, or whether the file still exists.
        </NotLoaded>
      )}
    </EditorFrame>
  );
}

/** How large a label is, in pixels of the image or in what the image shows. */
export function sizeOf(label: Label, ruler?: Ruler | null): string {
  const data = IMAGE.read(label);
  if (!data) return "";
  if (label.kind === "keypoints") {
    const points = Object.values((data as Payloads["keypoints"]).points);
    return plural(points.length, "point");
  }
  if (label.kind === "mask") return "";
  const shape = { kind: label.kind, data } as Shape;
  if (ruler) return ruler.size(shape);
  const { x0, y0, x1, y1 } = formOf(shape).bounds;
  return `${Math.round(x1 - x0)} × ${Math.round(y1 - y0)}`;
}

function Size({ label, ruler }: { label: Label; ruler: Ruler | null }) {
  const data = IMAGE.read(label);
  if (!data) return null;
  const shape = { kind: label.kind, data } as Shape;
  const { x0, y0, x1, y1 } = formOf(shape).bounds;
  const area = ruler?.area(shape);
  return (
    <>
      {ruler && label.kind !== "keypoints" && (
        <p className="num text-small text-ink-2">
          {ruler.size(shape)}
          {area && <>, {area}</>}
        </p>
      )}
      <p className="num text-caption text-ink-3">
        {(x1 > x0 || y1 > y0) && `${Math.round(x1 - x0)} × ${Math.round(y1 - y0)} px `}
        at {Math.round(x0)}, {Math.round(y0)}
      </p>
    </>
  );
}
