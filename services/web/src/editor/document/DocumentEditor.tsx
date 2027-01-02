/** Labels on the pages of a PDF: the layout, and fields with the text that is in them. */
import {
  FileText,
  ListOrdered,
  MoveHorizontal,
  RotateCw,
  Search,
  TextCursorInput,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { StoreApi } from "zustand";
import { plural } from "@/lib/format";
import { IconButton, Spinner, TextButton, toast } from "@/ui";
import { BoardCorner, BoardTools, useBoard } from "../canvas/Canvas";
import { usePicture } from "../canvas/picture";
import { PEEK, ThumbBar } from "../canvas/Thumb";
import { BoxTool } from "../canvas/tools/box";
import { useClasses, useEditor, useSession, useUnlinked } from "../context";
import { Divider, EditorFrame, ToolButton, useSmall } from "../Frame";
import { NotLoaded } from "../NotLoaded";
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
import { readPlace, writePlace } from "../place";
import { TableDock, useTable } from "../table/TableDock";
import { isSuggestion, type Label, type Labels } from "../types";
import { CheckValue } from "./CheckValue";
import { Elsewhere } from "./Elsewhere";
import { Find, type Found, paintFound } from "./Find";
import { Keys, PageField } from "./Keys";
import { ordered, pageOf } from "./layout";
import { OutcomeView } from "./OutcomeView";
import { chainsOf, linksOf, OrderTool, orderRelation, paintSteps, stepsOf } from "./order";
import { PageButtonOfPhone, PageList } from "./PageList";
import { Pages, usualSize } from "./pages";
import { describe, Reading } from "./Reading";
import { usePageReader } from "./readPage";
import { ScanNotice } from "./ScanNotice";
import { readTurns } from "./turn";
import { paintUnlinked } from "./unlinked";
import { fitPage, textFieldOf, Viewer } from "./viewer";
import { WordTool } from "./WordTool";

/** Boxes fit the words exactly, so their lines go around them. */
const OPTIONS = { linesOutside: true };

/** Whether the text shows beside the pages. The browser remembers it for the next document. */
const BESIDE = "oa-document-text";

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
  const [checking, setChecking] = useState<{ id: string; all: boolean } | null>(null);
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
  // biome-ignore lint/correctness/useExhaustiveDependencies: on a page that is turned, others come first
  const list = useMemo(() => asRead(labels), [labels, asRead, turns]);
  const links = useMemo(() => (type ? linksOf(labels.values(), type.id) : []), [labels, type]);
  const steps = useMemo(() => stepsOf(links), [links]);
  const unlinked = useUnlinked();
  const drawn = useRef<(() => void) | null>(null);
  const tableDrawn = useRef<(id: string) => void>(() => {});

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
        board.tools.set("box", new WordTool(viewer, (id) => setChecking({ id, all: false })));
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
      paintSteps(ctx, view, size, board, steps, links);
      paintUnlinked(ctx, view, size, board, unlinked);
      drawn.current?.();
    };
    board.stage.redraw("overlay");
  }, [board, viewer, steps, links, unlinked]);

  // --- Going through labels --------------------------------------------------------------------

  const classes = useClasses();
  const readable = useMemo(
    () => list.filter((l) => textFieldOf(classes.get(l.class_id), l)),
    [list, classes],
  );
  // What a model was least sure of comes first. Texts without such a number follow as they stand,
  // and at the end come headers and page numbers, which are left out of the document.
  const isRated = readable.some((l) => l.confidence !== null);
  const series = useMemo(() => {
    if (!isRated) return readable;
    const rank = (l: Label) => (roles?.[l.class_id] === "aside" ? 2 : 0) + (l.confidence ?? 1);
    return readable.toSorted((a, b) => rank(a) - rank(b));
  }, [readable, isRated, roles]);
  const check = () => {
    const [chosen] = session.state.selected;
    const start =
      series.find((l) => l.id === chosen) ??
      (isRated ? series.find(isSuggestion) : series.find((l) => pageOf(l) >= page)) ??
      series[0];
    if (start) setChecking({ id: start.id, all: true });
    else toast("No label here has a text to check");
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
  const checked = checking && labels.get(checking.id);
  const stopChecking = useCallback(() => {
    setChecking(null);
    board?.stage.host.focus({ preventScroll: true });
  }, [board]);
  useEffect(() => {
    if (checking && !checked) stopChecking();
  }, [checking, checked, stopChecking]);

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

  const { onRight: goOn } = useRight(
    (label) => viewer?.open(label),
    () => !!board?.takesEnter,
    asRead,
  );
  const onRight = checking ? undefined : goOn; // the panel with the text has its own way on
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

  const about = (
    <Inspector
      onRight={onRight}
      rightKeys={readable.length ? null : undefined} // it checks the texts
      belowList={!small}
      details={(label) =>
        viewer && <Reading label={label} viewer={viewer} onRead={reader.again(label)} />
      }
    />
  );

  return (
    <EditorFrame
      thumb={
        viewer && board
          ? (openPanel) => (
              <ThumbBar
                board={board}
                onDetails={openPanel}
                onRight={onRight}
                aside={
                  <>
                    {hasText && (
                      <IconButton
                        icon={FileText}
                        label="Show the text of the document"
                        size="md"
                        pressed={isOut}
                        onClick={toggleText}
                      />
                    )}
                    <IconButton
                      icon={RotateCw}
                      label="Turn this page"
                      size="md"
                      onClick={() => viewer.turn()}
                    />
                    <IconButton
                      icon={Search}
                      label="Find in this document"
                      size="md"
                      pressed={finding}
                      onClick={() => (finding ? close() : setFinding(true))}
                    />
                  </>
                }
              >
                {type && (
                  <ToolButton
                    icon={ListOrdered}
                    label="Reading order"
                    active={tool === "order"}
                    onClick={orderBlocks}
                  />
                )}
                {readable.length > 0 && (
                  <IconButton
                    icon={TextCursorInput}
                    label="Check the texts one by one"
                    size="md"
                    pressed={checking?.all ?? false}
                    onClick={checking ? stopChecking : check}
                  />
                )}
              </ThumbBar>
            )
          : undefined
      }
      peek={hasClasses ? PEEK : undefined}
      tools={
        board && (
          <BoardTools board={board}>
            {type && (
              <ToolButton
                icon={ListOrdered}
                label="Reading order"
                keys="n"
                active={tool === "order"}
                onClick={orderBlocks}
              />
            )}
          </BoardTools>
        )
      }
      bar={
        viewer &&
        board && (
          <>
            {viewer.pages.count > 1 && <PageField viewer={viewer} />}
            <BoardCorner board={board} />
            <IconButton
              icon={MoveHorizontal}
              label="Fit the width"
              keys="w"
              onClick={() => viewer.fitWidth()}
            />
            <IconButton
              icon={RotateCw}
              label="Turn this page"
              keys="shift+t"
              onClick={() => viewer.turn()}
            />
            <Divider vertical />
            <IconButton
              icon={Search}
              label="Find in this document"
              keys="mod+f"
              pressed={finding}
              onClick={() => (finding ? close() : setFinding(true))}
            />
            {readable.length > 0 && (
              <IconButton
                icon={TextCursorInput}
                label="Check the texts one by one"
                keys="enter"
                pressed={checking?.all ?? false}
                onClick={checking ? stopChecking : check}
              />
            )}
            {hasText && (
              <IconButton
                icon={FileText}
                label="Show the text of the document"
                keys="shift+d"
                pressed={isOut}
                onClick={toggleText}
              />
            )}
          </>
        )
      }
      bottom={
        board &&
        cells &&
        viewer &&
        table && (
          <TableDock
            key={table.id}
            board={board}
            cells={cells}
            label={table}
            isBeingRead={reader.reading.has(table.id)}
          />
        )
      }
      panel={
        <>
          {small && <div className="in-data-[size=peek]:hidden">{about}</div>}
          <Suggestions finder={reader.finder} />
          <Models look="button" place={() => ({ page })} finder={reader.finder} />
          <Compare />
          <ItemQuestions />
          {!small && <Classes />}
          <Relations />
          <LabelList
            order={list}
            heading={(label) => `Page ${pageOf(label) + 1}`}
            describe={(label) => viewer && describe(viewer, label, classes.get(label.class_id))}
            note={
              empty.length > 0 &&
              !reader.finder?.isBusy &&
              !reader.reading.size && (
                <>
                  <span className="flex-1">{plural(empty.length, "label")} without text</span>
                  <TextButton onClick={fill}>Fill in from the page</TextButton>
                </>
              )
            }
            onPick={(label) => board?.show(label.id) || viewer?.reach(label)}
            onOpen={(label) => viewer?.open(label)}
            empty="Nothing is labeled yet. Choose a class, then click a word or drag a box."
          />
          {small ? <Classes /> : about}
        </>
      }
    >
      <div className="absolute inset-0 flex">
        {viewer && viewer.pages.count > 1 && !small && !isOut && <PageList viewer={viewer} />}
        <div className="relative min-w-0 flex-1">
          {view}
          {viewer && <Elsewhere viewer={viewer} drawn={drawn} />}
          {viewer && small && viewer.pages.count > 1 && <PageButtonOfPhone viewer={viewer} />}
          {viewer && !checking && !finding && <ScanNotice viewer={viewer} />}
          {viewer && (
            // Again after the keys of the canvas, whenever those start over.
            <Keys
              key={String(tool === "brush")}
              viewer={viewer}
              step={step}
              check={readable.length ? check : null}
              order={type ? orderBlocks : null}
              text={hasText ? toggleText : null}
              find={() => setFinding(true)}
            />
          )}
          {viewer && finding && (
            <Find
              viewer={viewer}
              onFound={(all, current) => {
                found.current = { all, current };
                board?.stage.redraw("overlay");
              }}
              onClose={close}
            />
          )}
          {viewer && checking && checked && (
            <CheckValue
              viewer={viewer}
              label={checked}
              series={checking.all ? series : null}
              onOpen={(label) => setChecking({ id: label.id, all: true })}
              onClose={stopChecking}
            />
          )}
          {!viewer && !failed && item.url && (
            <Spinner className="absolute top-3 left-3 text-ink-3" />
          )}
          {failed && item.state !== "failed" && <NotLoaded>{failed}</NotLoaded>}
          {viewer && cells && isOut && small && !checking && (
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

/** Part of the state of something that is not there from the start. */
function useStateOf<S, T>(
  owner: { store: StoreApi<S> } | null,
  select: (state: S) => T,
  otherwise: T,
): T {
  return useSyncExternalStore(owner ? owner.store.subscribe : never, () =>
    owner ? select(owner.store.getState()) : otherwise,
  );
}
const never = () => () => {};
