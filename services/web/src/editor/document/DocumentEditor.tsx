/** Labels on the pages of a PDF: the layout, and fields with the text that is in them. */
import {
  FileText,
  ListOrdered,
  type LucideIcon,
  MoveHorizontal,
  RotateCw,
  ScanText,
  Search,
  TextCursorInput,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { plural } from "@/lib/format";
import { Button, IconButton, Kbd, Spinner } from "@/ui";
import { BoardCorner, BoardTools, useBoard } from "../canvas/Canvas";
import { BoardNext } from "../canvas/Next";
import { GoThrough, OneByOne, useOneByOne } from "../canvas/OneByOne";
import { usePicture } from "../canvas/picture";
import { PEEK, ThumbBar } from "../canvas/Thumb";
import { BoxTool } from "../canvas/tools/box";
import { useClasses, useEditor, useSession, useUnlinked } from "../context";
import { Divider, EditorFrame, ToolButton, useSmall } from "../Frame";
import { NotLoaded } from "../NotLoaded";
import { chainsOf, linksOf, orderRelation, stepsOf } from "../order";
import { Compare, ItemQuestions, Marks, Models, Suggestions, useChosen, useRight } from "../panels";
import { fieldOf } from "../panels/Attributes";
import { readPlace, writePlace } from "../place";
import { useReview, useSightOn } from "../review/hooks";
import { isBlank } from "../table/grid";
import { CellsNext, sizeOfTable, TableDock, useTable } from "../table/TableDock";
import type { Label, Labels } from "../types";
import { describe, OnOtherPages, PageSays, placeOf } from "./About";
import { Find, type Found, paintFound } from "./Find";
import { Keys, PageField } from "./Keys";
import { ordered, pageOf } from "./layout";
import { OutcomeView } from "./OutcomeView";
import { OrderTool, paintSteps } from "./order";
import { PageButtonOfPhone, PageList } from "./PageList";
import { Pages, usualSize } from "./pages";
import { usePageReader } from "./readPage";
import { useScan } from "./scan";
import { useStateOf } from "./state";
import { readTurns } from "./turn";
import { paintUnlinked } from "./unlinked";
import { fitPage, textFieldOf, Viewer } from "./viewer";
import { WordTool } from "./WordTool";

/** Boxes fit the words exactly, so their lines go around them. */
const OPTIONS = { linesOutside: true };

/** Whether the text shows beside the pages. The browser remembers it for the next document. */
const BESIDE = "oa-document-text";

/** Letters that fit into the bar beside everything else. */
const SHORT = 36;

export default function DocumentEditor() {
  const { board, view } = useBoard(undefined, OPTIONS);
  const session = useSession();
  const item = useEditor((s) => s.workspace.item);
  const schema = useEditor((s) => s.workspace.label_schema);
  const roles = useEditor((s) => s.workspace.block_roles);
  const hasClasses = !!schema.classes?.length;
  const labels = useEditor((s) => s.labels);
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [finding, setFinding] = useState(false);
  const found = useRef<{ all: Found[]; current: Found | null }>({ all: [], current: null });

  const type = useMemo(() => orderRelation(schema), [schema]);
  const turns = useStateOf(viewer, (s) => s.turns, null);
  const asRead = useCallback(
    (labels: Labels) =>
      ordered(
        labels,
        viewer?.boundsOf,
        type ? chainsOf(linksOf(labels.values(), type.id)) : undefined,
      ),
    [viewer, type],
  );
  useSightOn(viewer && board, ({ labels: [first] }) => {
    if (first) viewer!.turnTo(first);
    return undefined;
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: on a page that is turned, others come first
  const list = useMemo(() => asRead(labels), [labels, asRead, turns]);
  const links = useMemo(() => (type ? linksOf(labels.values(), type.id) : []), [labels, type]);
  const places = useMemo(() => stepsOf(links), [links]);
  const unlinked = useUnlinked();
  const tableDrawn = useRef<(id: string) => void>(() => {});
  const unread = useRef<(id: string) => void>(() => {});

  const [first] = useState(() => Math.max(0, readPlace("page") - 1));
  useEffect(() => {
    if (!board || !item.url) return;
    let viewer: Viewer | null = null;
    let gone = false;
    const { pages, close } = Pages.open(
      item.url,
      usualSize(item),
      item.page_count ?? 1,
      item.words_url,
    );
    pages.then(
      (pages) => {
        if (gone) return pages.close();
        viewer = new Viewer(board, pages, first);
        board.tools.set("box", new WordTool(viewer, (id) => unread.current(id)));
        board.tools.set(
          "table",
          new BoxTool(board, viewer.tableIn, (id) => tableDrawn.current(id)),
        );
        if (type) {
          board.tools.set("order", new OrderTool(board, type));
          board.unlinked.add(type.id);
        }
        board.tell();
        setViewer(viewer);
        if (import.meta.env.DEV) Object.assign(window, { viewer });
      },
      (error: Error) => !gone && setFailed(error.message),
    );
    return () => {
      gone = true;
      viewer?.destroy();
      if (viewer) viewer.pages.close();
      else close();
    };
  }, [board, item, type, first]);

  // Until the document is open, its first page is there as a small picture.
  const thumb = usePicture(item.thumb_url ?? null);
  useEffect(() => {
    if (!board || viewer || !thumb || first > 0 || readTurns(item.id)[0]) return;
    board.stage.setPicture(thumb.image, ...usualSize(item));
    fitPage(board);
  }, [board, viewer, thumb, item, first]);

  // The page is part of the address, so people can send each other to it.
  const page = useStateOf(viewer, (s) => s.page, first);
  const taskId = session.state.workspace.task.id;
  useEffect(() => {
    if (!viewer) return;
    const timer = setTimeout(() => writePlace(taskId, "page", page + 1), 500);
    return () => clearTimeout(timer);
  }, [viewer, page, taskId]);

  useEffect(() => {
    if (!board || !viewer) return;
    board.extra = (ctx, view, size) => {
      const { all, current } = found.current;
      if (all.length)
        for (const { page, view: at } of viewer.inSight(view, size))
          paintFound(ctx, at, size, all, current, page);
      paintSteps(ctx, view, size, board, places, links);
      paintUnlinked(ctx, view, size, board, unlinked);
    };
    board.stage.redraw("overlay");
  }, [board, viewer, places, links, unlinked]);

  // --- Going through labels --------------------------------------------------------------------

  const classes = useClasses();
  // What a model was least sure of comes first. Labels without such a number follow as they stand,
  // and at the end come headers and page numbers, which are left out of the document.
  const series = useMemo(() => {
    if (!list.some((l) => l.confidence !== null)) return list;
    const rank = (l: Label) => (roles?.[l.class_id] === "aside" ? 2 : 0) + (l.confidence ?? 1);
    return list.toSorted((a, b) => rank(a) - rank(b));
  }, [list, roles]);
  const steps = useOneByOne(board, series);
  const oneByOne = useEditor((s) => s.oneByOne);
  useEffect(() => {
    if (viewer && !oneByOne) viewer.locked = false;
  }, [viewer, oneByOne]);
  // On a scan somebody has to type what a new box says.
  unread.current = (id) => {
    const label = session.state.labels.get(id);
    const field = label && textFieldOf(classes.get(label.class_id), label);
    if (!field || board?.state.touch) return;
    requestAnimationFrame(() => fieldOf(document, field.id)?.focus({ preventScroll: true }));
  };
  // Labels made before their class had a field for the words, or before those were known.
  const readOnly = useEditor((s) => s.readOnly);
  const drawings = useStateOf(viewer, (s) => s.drawn, 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the words of a page come later
  const empty = useMemo(
    () => (readOnly ? [] : (viewer?.withoutText() ?? [])),
    [viewer, labels, readOnly, drawings],
  );
  const fill = () =>
    session.change((draft) => {
      for (const { filled } of empty) draft.put(filled());
    });
  const step = (by: 1 | -1) => {
    if (!viewer || !list.length) return;
    const last = [...session.state.selected].at(-1);
    const at = list.findIndex((l) => l.id === last);
    const here = list.findIndex((l) => pageOf(l) >= page);
    const next = at < 0 ? (here < 0 ? 0 : here) : (at + by + list.length) % list.length;
    viewer.open(list[next]!);
  };
  const reader = usePageReader(viewer);
  tableDrawn.current = reader.readDrawn;
  const small = useSmall();
  // The text of a document makes sense where its blocks are labeled, and not for fields of a form.
  const hasText = Object.keys(roles ?? {}).length > 0;
  const [isBeside, setBeside] = useState(() => localStorage.getItem(BESIDE) === "1");
  const isOut = hasText && isBeside;
  const toggleText = () => {
    localStorage.setItem(BESIDE, isBeside ? "0" : "1");
    setBeside(!isBeside);
  };

  const tool = useStateOf(board, (s) => s.tool, "select");
  const close = () => {
    setFinding(false);
    board?.stage.host.focus({ preventScroll: true });
  };
  const orderBlocks = () => {
    session.select([]);
    board?.pickTool(tool === "order" ? "select" : "order");
  };
  // A reviewer who changes the order by hand has the tool for it until that is done, and comes back
  // to the question by putting it down.
  const { review } = session;
  const isByHand = useReview((s) => s.editing && review?.dispute?.about === "order");
  useEffect(() => {
    if (!board || !isByHand) return;
    session.select([]);
    board.pickTool("order");
    return () => board.pickTool("select");
  }, [board, session, isByHand]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when another tool is chosen
  useEffect(() => {
    if (isByHand && tool !== "order") review!.go(review!.dispute!.id);
  }, [tool]);

  const { onRight, onCheck } = useRight(
    (label) => label && viewer?.open(label),
    () => !!board?.takesEnter,
    asRead,
  );
  const { cells, label: table } = useTable(board);

  // The pages get another width, and are read there.
  const isBesideText = !!viewer && !!cells && isOut && !small;
  const wasBesideText = useRef(false);
  useEffect(() => {
    if (!viewer || wasBesideText.current === isBesideText) return;
    wasBesideText.current = isBesideText;
    viewer.board.stage.measure();
    if (isBesideText) viewer.fitWidth();
    else fitPage(viewer.board);
  }, [viewer, isBesideText]);

  const [one, more] = useChosen();
  const label = one && !more ? one : null;
  const isRead = label && reader.reading.has(label.id);
  const field = label && textFieldOf(classes.get(label.class_id), label);
  const text = field && String(label.attributes[field.id] ?? "");
  const isEmpty = label?.kind === "table" ? isBlank(label.data) : text === "";
  // Decided when it is selected, so that the field stays where it is while somebody types.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
  const isLong = useMemo(
    () => text === "" || (!!text && (text.length > SHORT || text.includes("\n"))),
    [label?.id, field?.id, isRead],
  );
  const read = label && reader.again(label);
  const toRead = read && {
    label: isEmpty ? "Read it" : "Read it again",
    icon: ScanText,
    onSelect: read,
  };
  const about = viewer && label && (
    <>
      <OnOtherPages viewer={viewer} label={label} />
      <PageSays viewer={viewer} label={label} />
    </>
  );

  const scan = useScan(viewer);
  const canFill = empty.length > 0 && !reader.finder?.isBusy && !reader.reading.size;
  const helps = [
    scan && {
      icon: ScanText,
      label: "Find words",
      about: "This page is a scan. Boxes then close in on its words and take what they say.",
      run: scan.find,
    },
    canFill
      ? {
          icon: TextCursorInput,
          label: `Fill in ${plural(empty.length, "text")}`,
          about: "For labels without text, and for tables without rows and columns.",
          run: fill,
        }
      : null,
  ];
  const models = <Models finder={reader.finder} helps={helps} place={() => ({ page })} />;
  const order = type && (
    <ToolButton
      icon={ListOrdered}
      label="Reading order"
      keys="n"
      active={tool === "order"}
      onClick={orderBlocks}
    />
  );
  const turn = viewer && (
    <Act icon={RotateCw} keys="shift+t" onClick={() => viewer.turn()}>
      Turn page
    </Act>
  );
  const find = viewer && finding && (
    <Find
      viewer={viewer}
      onFound={(all, current) => {
        found.current = { all, current };
        board?.stage.redraw("overlay");
      }}
      onClose={close}
      className={small ? "absolute inset-x-2 top-2 z-20 rounded-md bg-raised p-1.5 shadow-pop" : ""}
    />
  );
  const search = (
    <IconButton
      icon={Search}
      label="Find in this document"
      keys="mod+f"
      size={small ? "md" : undefined}
      pressed={finding}
      onClick={() => (finding ? close() : setFinding(true))}
    />
  );
  const asText = hasText && (
    <IconButton
      icon={FileText}
      label="Show the text of the document"
      keys="shift+d"
      size={small ? "md" : undefined}
      pressed={isOut}
      onClick={toggleText}
    />
  );
  const through = board && viewer && (
    <OneByOne
      board={board}
      order={series}
      onShow={(id, covered) => viewer.study(labels.get(id)!, covered)}
      above={(label) => <PageSays viewer={viewer} label={label} />}
    />
  );

  return (
    <EditorFrame
      thumb={
        viewer && board && cells
          ? () =>
              oneByOne ? (
                through
              ) : (
                <CellsNext cells={cells}>
                  <ThumbBar
                    board={board}
                    onDetails={() => session.store.setState({ oneByOne: true })}
                    acts={toRead ? [toRead] : []}
                    look={turn}
                    aside={
                      <>
                        {asText}
                        {search}
                      </>
                    }
                  >
                    {order}
                    {models}
                  </ThumbBar>
                </CellsNext>
              )
          : undefined
      }
      peek={hasClasses ? PEEK : undefined}
      tools={
        board && (
          <>
            <BoardTools board={board}>{order}</BoardTools>
            {board.draws && <Divider />}
            {models}
          </>
        )
      }
      bar={
        viewer && (
          <>
            {find || search}
            {asText}
          </>
        )
      }
      corner={
        viewer &&
        board && (
          <>
            {viewer.pages.count > 1 && <PageField viewer={viewer} />}
            <BoardCorner board={board} whole="Whole page">
              <div className="-mx-1.5 border-t pt-2">
                <Act icon={MoveHorizontal} keys="w" onClick={() => viewer.fitWidth()}>
                  Fit width
                </Act>
                {turn}
              </div>
            </BoardCorner>
          </>
        )
      }
      next={
        viewer &&
        board &&
        cells &&
        (oneByOne ? (
          through
        ) : (
          <CellsNext cells={cells}>
            <BoardNext
              board={board}
              finder={reader.finder}
              onRight={onRight}
              onCheck={onCheck}
              keys="alt"
              isLong={isLong}
              above={about}
              note={
                isRead ? (
                  <span role="status" title="If you change it now, yours stays">
                    Reading
                  </span>
                ) : (
                  label?.kind === "table" && sizeOfTable(label.data)
                )
              }
              actions={
                isEmpty &&
                toRead &&
                !isRead && <IconButton icon={ScanText} label="Read it" onClick={toRead.onSelect} />
              }
              more={label ? [{ heading: placeOf(label) }, !isEmpty && toRead] : []}
              otherwise={
                scan ? (
                  <Next icon={ScanText} isBusy={scan.isBusy} onClick={scan.find} what="A scan">
                    Find words
                  </Next>
                ) : canFill ? (
                  <Next icon={TextCursorInput} onClick={fill} what={`${empty.length} without text`}>
                    Fill in
                  </Next>
                ) : (
                  <GoThrough steps={steps} />
                )
              }
            />
          </CellsNext>
        ))
      }
      bottom={
        board &&
        cells &&
        viewer &&
        table &&
        !oneByOne && <TableDock key={table.id} board={board} cells={cells} label={table} />
      }
      panel={
        <>
          {small && <Suggestions finder={reader.finder} {...{ onCheck, onRight }} />}
          <Compare />
          <Marks
            digits={!oneByOne}
            order={list}
            describe={(label) => viewer && describe(viewer, label, classes.get(label.class_id))}
            note={(label) => pageOf(label) !== page && `p. ${pageOf(label) + 1}`}
            onPick={(label) => board?.show(label.id) || viewer?.reach(label)}
            onOpen={(label) => viewer?.open(label)}
          />
          <ItemQuestions />
        </>
      }
    >
      <div className="absolute inset-0 flex">
        {viewer && viewer.pages.count > 1 && !small && !isOut && <PageList viewer={viewer} />}
        <div className="relative min-w-0 flex-1">
          {view}
          {viewer && small && viewer.pages.count > 1 && <PageButtonOfPhone viewer={viewer} />}
          {viewer && (
            // Again after the keys of the canvas, whenever those start over.
            <Keys
              key={String(tool === "brush")}
              viewer={viewer}
              step={step}
              order={type ? orderBlocks : null}
              text={hasText ? toggleText : null}
              find={() => setFinding(true)}
            />
          )}
          {small && find}
          {!viewer && !failed && item.url && (
            <Spinner className="absolute top-3 left-3 text-ink-3" />
          )}
          {failed && item.state !== "failed" && <NotLoaded>{failed}</NotLoaded>}
          {viewer && cells && isOut && small && !oneByOne && (
            <OutcomeView
              viewer={viewer}
              cells={cells}
              page={page}
              labels={list}
              reading={reader.reading}
              onClose={toggleText}
              className="absolute inset-0 z-40"
            />
          )}
        </div>
        {isBesideText && (
          <OutcomeView
            viewer={viewer}
            cells={cells}
            page={page}
            labels={list}
            reading={reader.reading}
            onClose={toggleText}
            className="w-1/2 border-l"
          />
        )}
      </div>
    </EditorFrame>
  );
}

/** What can be done with the page, in the popover about how things look. */
function Act({
  icon,
  keys,
  onClick,
  children,
}: {
  icon: LucideIcon;
  keys: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button variant="ghost" size="sm" icon={icon} className="w-full px-1.5" onClick={onClick}>
      <span className="flex-1 text-left">{children}</span>
      <Kbd keys={keys} className="pointer-coarse:hidden" />
    </Button>
  );
}

/** What is good to do next on this page, and why. */
function Next({
  what,
  icon,
  isBusy,
  onClick,
  children,
}: {
  what: string;
  icon: LucideIcon;
  isBusy?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <>
      <span className="num mr-3 whitespace-nowrap">{what}</span>
      <Button size="sm" icon={icon} loading={isBusy} onClick={onClick}>
        {children}
      </Button>
    </>
  );
}
