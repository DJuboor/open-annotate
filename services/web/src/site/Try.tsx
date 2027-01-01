/** The demo: tabs, the editor in its frame, and what it exports beside it. */
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { CopyButton } from "./Install";
import { type FromDemo, KINDS, type Kind, type KindId, type Row, type ToDemo } from "./kinds";
import { DEMO } from "./links";

const OWN = "image/jpeg,image/png,image/webp,application/pdf,text/plain,.md,audio/*";
const FIRST: Kind = KINDS[0];
type Model = Extract<FromDemo, { model: unknown }>["model"];

export function Try({ kinds }: { kinds: Kind[] }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [kind, setKind] = useState(FIRST);
  const [address, setAddress] = useState<string>();
  const [open, setOpen] = useState(false);
  const [labels, setLabels] = useState<Extract<FromDemo, { rows: unknown }> | null>(null);
  const [model, setModel] = useState<Model | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [whole, setWhole] = useState(false);
  /** What the demo shows. It asks for this when it has started. */
  const wanted = useRef<ToDemo>({ show: FIRST.id as KindId });

  const tell = useCallback((message: ToDemo) => {
    frame.current?.contentWindow?.postMessage(message, window.location.origin);
  }, []);
  const bring = useCallback(
    (file: File | undefined) => {
      if (!file) return;
      setProblem(null);
      wanted.current = { file };
      tell(wanted.current);
      frame.current?.scrollIntoView({ block: "nearest" });
    },
    [tell],
  );

  // The text of this page comes first, then the editor.
  useEffect(() => {
    const load = () => setAddress("site-demo.html");
    if (document.readyState === "complete") return load();
    window.addEventListener("load", load, { once: true });
    return () => window.removeEventListener("load", load);
  }, []);

  useEffect(() => {
    const listen = ({ data, source }: MessageEvent<FromDemo>) => {
      if (source !== frame.current?.contentWindow) return;
      if ("ready" in data) tell(wanted.current);
      // It has the photo, and needs a moment to draw it.
      else if ("seen" in data) setTimeout(() => setOpen(true), 200);
      else if ("escape" in data) setWhole(false);
      else if ("problem" in data) setProblem(data.problem);
      else if ("model" in data) setModel(data.model);
      else {
        setLabels(data);
        if (data.own) setKind(KINDS.find((k) => k.id === data.kind)!);
      }
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, [tell]);

  useEffect(() => {
    if (!whole) return;
    const leave = ({ key }: { key: string }) => {
      if (key === "Escape") setWhole(false);
    };
    window.addEventListener("keydown", leave);
    return () => window.removeEventListener("keydown", leave);
  }, [whole]);

  // A file that lands next to the demo would replace the whole page.
  useEffect(() => {
    const over = (event: DragEvent) => event.preventDefault();
    const drop = (event: DragEvent) => {
      event.preventDefault();
      bring(event.dataTransfer?.files[0]);
    };
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, [bring]);

  const show = (next: Kind) => {
    wanted.current = { show: next.id as KindId };
    setKind(next);
    setLabels(null);
    setProblem(null);
    tell(wanted.current);
  };
  // The model is large, so it waits for somebody with a pointer who comes to use it.
  const near = () => {
    if (kind.id === "outline" && matchMedia("(pointer: fine)").matches) tell({ near: true });
  };

  return (
    <section id="try" className={whole ? "section wide whole" : "section wide"}>
      <h2>This is the real editor, not a video</h2>
      <p className="lead">
        {kinds.length} kinds of work with real data, right here and without an account. What you
        label shows up beside it, as your training code would get it. <a href={DEMO}>The demo</a>{" "}
        has the rest of the app: datasets on a map, reviews, reports and a team at work.
      </p>
      <Tabs
        kinds={kinds}
        chosen={labels?.own ? null : kind.id}
        onChoose={(k, clicked) => {
          show(k);
          // Who clicks goes on with the editor, and its keys. Who uses the keyboard stays here.
          if (clicked) frame.current?.contentWindow?.focus();
        }}
      />
      {/* It is about the first item. After that people know how it works, and nothing moves up. */}
      <p
        className="first"
        role={problem ? "alert" : undefined}
        data-done={(!problem && labels?.isFirst === false) || undefined}
      >
        {problem ?? <First kind={kind} own={labels?.own ?? null} />}
      </p>
      <div id="demo" role="tabpanel" aria-label={kind.tab} className="contents">
        <div className="inner" data-kind={kind.id} onPointerEnter={near}>
          <div className="editor">
            {address && (
              <iframe ref={frame} src={address} title={`Editor: ${kind.tab}`} allow="fullscreen" />
            )}
            {!open && (
              <div className="poster">
                <img
                  src="samples/street-fishing-boats-sopot.jpg"
                  width={1280}
                  height={720}
                  crossOrigin="anonymous"
                  alt="Two fishing boats on a beach"
                />
                <p role="status">Opening the editor</p>
              </div>
            )}
          </div>
          <Export kind={kind} labels={labels} />
        </div>
      </div>
      <div className="under">
        <button type="button" className="button" onClick={() => picker.current?.click()}>
          Your own file
        </button>
        <button type="button" className="button" onClick={() => setWhole(!whole)}>
          {whole ? "Back to the page" : "Whole window"}
        </button>
        <input
          ref={picker}
          type="file"
          accept={OWN}
          className="sr-only"
          tabIndex={-1}
          aria-label="Your own file"
          onChange={(e) => {
            bring(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
        <p>
          A picture, PDF, text or recording. It stays in this tab: nothing is uploaded, and the
          network panel of your browser shows it.{" "}
          <span role="status">
            {kind.id === "video"
              ? "UETrack follows the ship in your browser, on your own computer. The model and what runs it are 30 MB."
              : (kind.id === "outline" || model) && `${describe(model)}.`}
          </span>
        </p>
      </div>
    </section>
  );
}

/** The kinds of work in one row. It is wider than most windows, so a button at its end says so. */
function Tabs({
  kinds,
  chosen,
  onChoose,
}: {
  kinds: Kind[];
  chosen: string | null;
  onChoose: (kind: Kind, clicked: boolean) => void;
}) {
  const row = useRef<HTMLDivElement>(null);
  const [hidden, setHidden] = useState({ before: false, after: false });
  useEffect(() => {
    const element = row.current!;
    const look = () => {
      const { scrollLeft, clientWidth, scrollWidth } = element;
      setHidden({ before: scrollLeft > 8, after: scrollLeft + clientWidth < scrollWidth - 8 });
    };
    const size = new ResizeObserver(look);
    size.observe(element);
    element.addEventListener("scroll", look, { passive: true });
    return () => {
      size.disconnect();
      element.removeEventListener("scroll", look);
    };
  }, []);
  const move = ({ key, currentTarget, target }: KeyboardEvent<HTMLElement>) => {
    const by = { ArrowRight: 1, ArrowLeft: -1 }[key];
    const tabs = [...currentTarget.children] as HTMLElement[];
    if (by) tabs[tabs.indexOf(target as HTMLElement) + by]?.focus();
  };
  const turn = (by: 1 | -1) =>
    row.current?.scrollBy({ left: by * row.current.clientWidth * 0.7, behavior: "smooth" });
  return (
    <div className="kinds" data-before={hidden.before} data-after={hidden.after}>
      <div className="tabs" role="tablist" aria-label="Kinds of work" onKeyDown={move} ref={row}>
        {kinds.map((k) => (
          <button
            key={k.id}
            type="button"
            role="tab"
            aria-selected={k.id === chosen}
            aria-controls="demo"
            onClick={(e) => {
              onChoose(k, e.detail > 0);
              // What is next to it comes into view as well.
              e.currentTarget.scrollIntoView({
                block: "nearest",
                inline: "center",
                behavior: "smooth",
              });
            }}
          >
            {k.tab}
          </button>
        ))}
      </div>
      {/* The keyboard goes from tab to tab, so these are for the mouse and for fingers. */}
      {hidden.before && <Turn label="Earlier kinds of work" onClick={() => turn(-1)} />}
      {hidden.after && <Turn label="More kinds of work" onClick={() => turn(1)} />}
    </div>
  );
}

const Turn = ({ label, onClick }: { label: string; onClick: () => void }) => (
  <button type="button" className="turn" tabIndex={-1} aria-label={label} onClick={onClick}>
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">
      <path d="m9 5 7 7-7 7" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  </button>
);

function First({ kind, own }: { kind: Kind; own: string | null }): ReactNode {
  if (own)
    return `${own} is open in this tab. The classes are examples, in your project you choose them.`;
  if (!kind.touch) return kind.first;
  return (
    <>
      <span className="pointer-coarse:hidden">{kind.first}</span>
      <span className="hidden pointer-coarse:inline">{kind.touch}</span>
    </>
  );
}

/** Which model finds the outlines, and how far it is. */
function describe(model: Model | null): string {
  switch (model?.phase) {
    case "loading":
      return `Getting EdgeTAM, ${Math.round(model.progress * 100)}% of 15 MB`;
    case "ready":
      return model.quick
        ? "EdgeTAM is running in your browser, on your own computer. The main things in these photos have outlines it made before"
        : "EdgeTAM is ready for your own pictures. It is slow in this browser, so the samples use outlines it made before";
    case "failed":
      return "This browser could not start EdgeTAM. The samples still work, with outlines it made before";
    default:
      return "Outlines made with EdgeTAM. The model and what runs it are 22 MB and load when you start";
  }
}

const MANY_NUMBERS = /(?:-?[\d.]+, ){20,}-?[\d.]+/g;

/** A row that can be read: long lists of numbers and long texts are cut. */
function readable({ id, text }: Row): string {
  const cut = text.replace(MANY_NUMBERS, (all) => {
    const numbers = all.split(", ");
    return `${numbers.slice(0, 10).join(", ")}, … ${numbers.length - 10} more`;
  });
  const lines = cut.split("\n");
  if (lines.length > 12)
    return [...lines.slice(0, 8), `… ${lines.length - 8} more lines`].join("\n");
  if (id !== "row") return cut;
  const short = (_: string, value: unknown) =>
    typeof value === "string" && value.length > 70 ? `${value.slice(0, 70)}…` : value;
  return JSON.stringify(JSON.parse(text), short, 2);
}

function Export({
  kind,
  labels,
}: {
  kind: Kind;
  labels: { rows: Row[]; latest: string | null } | null;
}) {
  const rows = labels?.rows ?? [];
  const list = useRef<HTMLOListElement>(null);
  const latest = labels?.latest;
  // The label somebody works on stays in view. Only this list moves, never the page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: rows are new after every change
  useEffect(() => {
    const row = list.current?.querySelector<HTMLElement>("[data-latest]");
    if (row && list.current && rows.length > 1) list.current.scrollTop = row.offsetTop - 12;
  }, [labels]);
  const kept = rows.filter((r) => !r.draft);
  return (
    <aside className="export" aria-label="Export">
      <header>
        <div>
          <h2>{kind.format}</h2>
          <p>{kind.part}</p>
        </div>
        {kept.length > 0 && (
          <CopyButton
            text={() =>
              (kind.id === "voice" ? "WEBVTT\n\n" : "") +
              kept.map((r) => r.text).join(kind.id === "voice" ? "\n\n" : "\n")
            }
          />
        )}
      </header>
      {rows.length === 0 ? (
        <p className="empty">What you label appears here at once, as it is exported.</p>
      ) : (
        <ol ref={list}>
          {rows.map((row) => (
            <li key={row.id} data-draft={row.draft} data-latest={row.id === latest || undefined}>
              {row.color && <i style={{ background: row.color }} />}
              <code>{readable(row)}</code>
            </li>
          ))}
        </ol>
      )}
    </aside>
  );
}
