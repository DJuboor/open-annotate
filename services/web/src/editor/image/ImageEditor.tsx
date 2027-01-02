/** Labels on an image: boxes, outlines, lines, keypoints and masks, and questions about it. */
import { useEffect, useMemo } from "react";
import { plural } from "@/lib/format";
import { Spinner } from "@/ui";
import { IMAGE } from "../canvas/board";
import { BoardCorner, BoardTools, useBoard } from "../canvas/Canvas";
import { formOf } from "../canvas/draw";
import type { Shape } from "../canvas/geometry";
import { Light } from "../canvas/Light";
import { BoardNext } from "../canvas/Next";
import { GoThrough, OneByOne, useOneByOne } from "../canvas/OneByOne";
import { usePicture } from "../canvas/picture";
import { PEEK, ThumbBar } from "../canvas/Thumb";
import { partOf } from "../canvas/tools/smart/segmenter";
import { useEditor, useSession, useWritten } from "../context";
import { Divider, EditorFrame, useSmall } from "../Frame";
import { NotLoaded } from "../NotLoaded";
import {
  Compare,
  ItemQuestions,
  Marks,
  Models,
  Suggestions,
  useChosen,
  useFinder,
  useRight,
} from "../panels";
import { useSightOn } from "../review/hooks";
import { CellsNext, sizeOfTable, TableDock, useTable } from "../table/TableDock";
import type { Label, Payloads } from "../types";
import { FindByName, RestCard, useFindRest, useIsFinding, useRestHelp } from "./FindRest";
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

  useSightOn(width && height ? board : null);

  const written = useWritten();
  const reveal = (label: Label) => board?.reveal([label.id]);
  const { onRight, onCheck } = useRight(
    (label) => (label ? board?.bring([label]) : board?.stage.showAll()),
    () => !!board?.takesEnter,
  );
  const isPhone = useSmall();
  const { cells, label: table } = useTable(board);
  const oneByOne = useEditor((s) => s.oneByOne);
  const steps = useOneByOne(board);
  const [one, more] = useChosen();
  const isOne = one && !more;
  const part = seen && (() => partOf(seen()));
  const finder = useFinder(part);
  const models = <Models finder={finder} helps={[useRestHelp(rest)]} part={part} />;
  const looks = board && (
    <>
      <GapsSwitch board={board} />
      <Light stage={board.stage} />
    </>
  );

  return (
    <EditorFrame
      thumb={
        board && cells && canDraw
          ? () =>
              oneByOne ? (
                <OneByOne board={board} />
              ) : rest && isFinding ? (
                <RestCard board={board} tool={rest} />
              ) : (
                <CellsNext cells={cells}>
                  <ThumbBar
                    board={board}
                    onDetails={() => session.store.setState({ oneByOne: true })}
                    look={looks}
                  >
                    {models}
                  </ThumbBar>
                </CellsNext>
              )
          : undefined
      }
      peek={hasClasses ? PEEK : undefined}
      tools={
        board &&
        canDraw && (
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
      corner={board && canDraw && <BoardCorner board={board}>{looks}</BoardCorner>}
      next={
        board &&
        cells &&
        canDraw &&
        hasClasses &&
        (oneByOne ? (
          <OneByOne board={board} />
        ) : rest && isFinding ? (
          <RestCard board={board} tool={rest} />
        ) : (
          <CellsNext cells={cells}>
            <BoardNext
              board={board}
              finder={finder}
              onRight={onRight}
              onCheck={onCheck}
              keys="alt"
              note={table ? sizeOfTable(table.data) : isOne && realSize(one, ruler)}
              more={isOne ? [{ heading: placeOf(one) }] : []}
              otherwise={
                <FindByName tool={rest}>
                  <GoThrough steps={steps} />
                </FindByName>
              }
            />
          </CellsNext>
        ))
      }
      bottom={
        board &&
        cells &&
        table &&
        !oneByOne && <TableDock key={table.id} board={board} cells={cells} label={table} />
      }
      panel={
        <>
          {isPhone && <Suggestions {...{ finder, onCheck, onRight }} />}
          <Compare />
          <Marks
            digits={!oneByOne}
            describe={(label) => written(label)}
            note={ruler ? (label) => sizeOf(label, ruler) : undefined}
            onPick={(label) => board?.show(label.id)}
            onOpen={reveal}
          />
          <ItemQuestions />
        </>
      }
    >
      <div className={canDraw ? "contents" : "hidden"}>{view}</div>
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

/** How large the thing itself is, where the picture says how large a pixel is. */
function realSize(label: Label, ruler: Ruler | null): string | undefined {
  const data = IMAGE.read(label);
  if (!data || !ruler || label.kind === "keypoints" || label.kind === "mask") return;
  const shape = { kind: label.kind, data } as Shape;
  return [ruler.size(shape), ruler.area(shape)].filter(Boolean).join(", ");
}

/** How large it is in the picture, and where. */
function placeOf(label: Label): string {
  const data = IMAGE.read(label);
  if (!data) return "";
  const { x0, y0, x1, y1 } = formOf({ kind: label.kind, data } as Shape).bounds;
  const size = x1 > x0 || y1 > y0 ? `${Math.round(x1 - x0)} × ${Math.round(y1 - y0)} px ` : "";
  return `${size}at ${Math.round(x0)}, ${Math.round(y0)}`;
}
