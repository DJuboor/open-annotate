/**
 * Links between labels, such as "wheel is part of car", and labels that are the same thing. Shown
 * when the label schema has any. What is linked is chosen in the work; this is the list of it, and
 * the question which relation it is.
 */
import { ArrowLeftRight, ArrowRight, Equal, Link2, Sparkles, X } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { useMedia } from "@/lib/media";
import { useShortcuts } from "@/lib/shortcuts";
import { IconButton, Kbd, type Option, OptionList, Popover, Swatch, TextButton, toast } from "@/ui";
import { useClasses, useEditor, useMissing, useNumbers, useSession, useWritten } from "../context";
import { linkHint } from "../Hint";
import { type Link, sameLinks, thingsIn } from "../same";
import { isSuggestion, type Label } from "../types";
import { PanelSection } from "./Section";

type Describe = ((label: Label) => ReactNode) | undefined;
/** Selects what relations join, by a click on the row of these relations. */
type Pick = (ids: readonly string[], links: readonly Link[]) => void;

const MANY = 8; // links; from here on, only those of what is selected are listed

/** Whether the label schema has relations to link with, and whether labels can be the same thing. */
export function useLinking(): { links: boolean; same: boolean } {
  const all = useEditor((s) => s.workspace.label_schema.relations);
  return useMemo(
    () => ({
      links: !!all?.some((r) => (r.means ?? "link") === "link"),
      same: !!all?.some((r) => r.means === "same"),
    }),
    [all],
  );
}

export function Relations({
  describe,
}: {
  /** What tells one label from another, where that says more than its number. */
  describe?: (label: Label) => ReactNode;
}) {
  const session = useSession();
  const schema = useEditor((s) => s.workspace.label_schema);
  const labels = useEditor((s) => s.labels);
  const selected = useEditor((s) => s.selected);
  const linkMode = useEditor((s) => s.linkMode);
  const linking = useEditor((s) => s.linking);
  const readOnly = useEditor((s) => s.readOnly);
  const has = useLinking();
  const touch = useMedia("(pointer: coarse)");
  const [all, setAll] = useState(false);
  const [changing, setChanging] = useState<Link | null>(null);
  const [picked, setPicked] = useState({ selected: null as unknown, links: [] as string[] });
  const pick: Pick = (ids, links) => {
    session.select(ids);
    setPicked({ selected: session.state.selected, links: links.map((l) => l.id) });
  };

  const things = useMemo(() => [...new Set(thingsIn(labels, schema).values())], [labels, schema]);
  const links = useMemo(() => {
    const types = new Set(
      schema.relations?.flatMap((r) => ((r.means ?? "link") === "link" ? [r.id] : [])),
    );
    return [...labels.values()].filter(
      (l): l is Link => l.kind === "relation" && types.has(l.class_id),
    );
  }, [labels, schema]);
  /** What is selected, with the other mentions of the same thing. */
  const chosen = useMemo(() => {
    const known = thingsIn(labels, schema);
    return new Set([...selected].flatMap((id) => known.get(id)?.ids ?? [id]));
  }, [labels, schema, selected]);
  const theirs = links.filter((l) => chosen.has(l.data.source) || chosen.has(l.data.target));
  const some = !all && links.length > MANY && theirs.length > 0;

  useShortcuts(
    [
      {
        keys: "r",
        label: "Link to another label, or pair after pair",
        group: "Editing",
        run: () => session.startLink(),
      },
    ],
    has.links && !readOnly,
  );
  useShortcuts(
    [
      {
        keys: "shift+r",
        label: "These are the same thing",
        group: "Editing",
        run: () => session.startSame(),
      },
    ],
    has.same && !readOnly,
  );
  useShortcuts([{ keys: "escape", run: () => session.stopLink() }], linkMode !== null);
  // After a click on a row this is about its relation, and not about the labels that it joins.
  useShortcuts(
    [
      {
        keys: ["delete", "backspace"],
        run: () => {
          session.remove(picked.links);
          session.select([]);
        },
      },
    ],
    picked.selected === selected && !readOnly,
  );
  useReminder();

  if (!has.links && !has.same) return null;
  return (
    <>
      <PanelSection
        title="Relations"
        count={links.length + things.length}
        actions={
          !readOnly && (
            <>
              <SameButton size="xs" />
              <LinkButton size="xs" />
            </>
          )
        }
      >
        {linkMode && (
          <p className="flex items-center gap-2 px-4 pb-2 text-caption text-ink-2">
            <span className="flex-1">
              {linkHint(linkMode, !!linking, touch ? "Tap" : "Click")}.
            </span>
            <TextButton onClick={() => session.stopLink()}>Stop</TextButton>
          </p>
        )}
        {!readOnly && <Lacking />}
        {!links.length && !things.length && !linkMode && (
          <p className="px-4 pb-3 text-caption text-ink-3">
            {readOnly ? (
              "None."
            ) : (
              <>
                {has.links && (
                  <>
                    <Kbd keys="r" /> links two labels.{" "}
                  </>
                )}
                {has.same && (
                  <>
                    <Kbd keys="shift+r" /> joins labels that are the same thing.
                  </>
                )}
              </>
            )}
          </p>
        )}
        <div className="max-h-[min(18rem,32vh)] overflow-y-auto px-2 pb-2 max-md:max-h-none">
          {things.length > 0 && (
            <ul>
              {things
                .filter((t) => !some || t.ids.some((id) => chosen.has(id)))
                .map((thing) => (
                  <ThingRow
                    key={thing.ids[0]}
                    ids={thing.ids}
                    n={thing.number}
                    describe={describe}
                    onPick={pick}
                  />
                ))}
            </ul>
          )}
          <ul className={cn(things.length > 0 && links.length > 0 && "mt-1.5 border-t pt-1.5")}>
            {(some ? theirs : links).map((link) => (
              <LinkRow
                key={link.id}
                link={link}
                describe={describe}
                onPick={pick}
                onChange={setChanging}
              />
            ))}
          </ul>
          {(some || (all && links.length > MANY)) && (
            <div className="px-2 py-1.5">
              <TextButton onClick={() => setAll(!all)}>
                {some ? `Show all ${links.length}` : "Only those of the selected label"}
              </TextButton>
            </div>
          )}
        </div>
      </PanelSection>
      <Choice describe={describe} changing={changing} onChanged={() => setChanging(null)} />
    </>
  );
}

/** Starts a relation from the selected label, or pair after pair with none selected. */
export function LinkButton({ size }: { size: "xs" | "md" }) {
  const session = useSession();
  const on = useEditor((s) => s.linkMode === "once" || s.linkMode === "pairs");
  if (!useLinking().links) return null;
  return (
    <IconButton
      icon={Link2}
      label={on ? "Stop linking" : "Link to another label"}
      keys="r"
      size={size}
      pressed={on}
      onClick={() => (on ? session.stopLink() : session.startLink())}
    />
  );
}

/** Joins the selected labels, or whatever is selected from now on, as one thing. */
export function SameButton({ size }: { size: "xs" | "md" }) {
  const session = useSession();
  const on = useEditor((s) => s.linkMode === "same");
  if (!useLinking().same) return null;
  return (
    <IconButton
      icon={Equal}
      label={on ? "Stop joining" : "These are the same thing"}
      keys="shift+r"
      size={size}
      pressed={on}
      onClick={() => (on ? session.stopLink() : session.startSame())}
    />
  );
}

/** Labels that need a relation and have none yet. A click begins it. */
function Lacking() {
  const session = useSession();
  const missing = useMissing();
  const relations = useEditor((s) => s.workspace.label_schema.relations);
  const labels = useEditor((s) => s.labels);
  const classes = useClasses();
  const numbers = useNumbers();
  const needed = relations?.filter((r) => r.required) ?? [];
  return needed.map((relation) => {
    const without = missing.filter((p) => p.field === relation.id && p.annotation_id);
    if (!without.length) return null;
    return (
      <p
        key={relation.id}
        className="mx-2 mb-2 rounded-sm bg-need-soft px-2.5 py-2 text-caption text-need-ink"
      >
        {without.length === 1 ? "This needs" : "These need"} “{relation.name}”:{" "}
        {without.slice(0, MANY).map(({ annotation_id: id }, i) => (
          <span key={id}>
            {i > 0 && ", "}
            <button
              type="button"
              className="font-[580] underline underline-offset-2 pointer-coarse:py-2"
              onClick={() => {
                session.stopLink();
                session.select([id!]);
                session.startLink();
              }}
            >
              {classes.get(labels.get(id!)?.class_id ?? "")?.name} {numbers.get(id!)}
            </button>
          </span>
        ))}
        {without.length > MANY && ` and ${without.length - MANY} more`}
      </p>
    );
  });
}

/** After somebody submitted too early, the way to a missing relation is one click: its other end. */
function useReminder(): void {
  const session = useSession();
  const reminded = useEditor((s) => s.reminded);
  const missing = useMissing();
  const latest = useRef(missing);
  latest.current = missing;
  useEffect(() => {
    if (!reminded) return;
    const first = latest.current.find((p) => p.annotation_id);
    const { relations } = session.state.workspace.label_schema;
    if (!first || !relations?.some((r) => r.id === first.field)) return;
    session.stopLink();
    session.select([first.annotation_id!]);
    session.startLink();
  }, [reminded, session]);
}

const ROW = "group flex items-center gap-1 rounded-sm px-2 py-1 transition-colors hover:bg-hover";

function ThingRow({
  ids,
  n,
  describe,
  onPick,
}: {
  ids: readonly string[];
  n: number;
  describe: Describe;
  onPick: Pick;
}) {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const labels = useEditor((s) => s.labels);
  const schema = useEditor((s) => s.workspace.label_schema);
  const links = sameLinks(labels, schema).filter((l) => ids.includes(l.data.source));
  const on = useEditor((s) => ids.some((id) => s.selected.has(id)));
  /** The one mention that somebody selected, to take it out without breaking up the others. */
  const one = useEditor((s) =>
    s.selected.size === 1 && ids.length > 2 ? ids.find((id) => s.selected.has(id)) : undefined,
  );
  return (
    <li
      className={cn(ROW, on && "bg-accent-soft hover:bg-accent-soft")}
      onPointerEnter={() => session.hover(ids[0]!)}
      onPointerLeave={() => session.hover(null)}
    >
      <button
        type="button"
        onClick={() => onPick(ids, links)}
        className="flex min-h-7 min-w-0 flex-1 items-center gap-2 text-left pointer-coarse:min-h-10"
      >
        <End id={ids[0]!} describe={describe} wide />
        <span className="num shrink-0 text-caption text-ink-3" title={`Thing ${n}`}>
          {ids.length} times
        </span>
      </button>
      <Suggested links={links} />
      {!readOnly && (
        <Remove
          label={one ? "The selected label is something else" : "These are not the same thing"}
          onClick={() => {
            if (one) return session.leave(one);
            session.remove(links.map((l) => l.id));
          }}
        />
      )}
    </li>
  );
}

function LinkRow({
  link,
  describe,
  onPick,
  onChange,
}: {
  link: Link;
  describe: Describe;
  onPick: Pick;
  onChange: (link: Link) => void;
}) {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const { source, target } = link.data;
  const on = useEditor((s) => s.selected.has(source) && s.selected.has(target));
  const types = useEditor((s) => s.workspace.label_schema.relations) ?? [];
  const name = types.find((t) => t.id === link.class_id)?.name ?? link.class_id;
  const canChange =
    !readOnly &&
    session.relationsBetween(source, target).filter((r) => r.means !== "same").length > 1;
  return (
    <li className={cn(ROW, on && "bg-accent-soft hover:bg-accent-soft")}>
      <div className="min-w-0 flex-1">
        <button
          type="button"
          onClick={() => onPick([source, target], [link])}
          // A long beginning leaves room for the end.
          className="grid min-h-6 w-full min-w-0 grid-cols-[fit-content(60%)_auto_minmax(0,1fr)] items-center gap-1.5 text-left pointer-coarse:min-h-8"
        >
          <End id={source} describe={describe} />
          <ArrowRight className="size-3 shrink-0 text-ink-3" aria-hidden />
          <End id={target} describe={describe} />
        </button>
        {canChange ? (
          <button
            type="button"
            title="Choose another relation"
            onClick={() => onChange(link)}
            className="block max-w-full truncate rounded-xs pl-4.5 text-caption text-ink-2 decoration-ink-4 underline-offset-3 hover:underline pointer-coarse:min-h-8 pointer-coarse:underline"
          >
            {name}
          </button>
        ) : (
          <span className="block truncate pl-4.5 text-caption text-ink-2">{name}</span>
        )}
      </div>
      <Suggested links={[link]} />
      {!readOnly && <Remove label="Remove" onClick={() => session.remove([link.id])} />}
    </li>
  );
}

/** Says that links are right that a model suggested or that came with a file. */
function Suggested({ links }: { links: Link[] }) {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const open = links.filter(isSuggestion);
  if (!open.length) return null;
  if (readOnly) return <Sparkles className="size-3.5 shrink-0 text-ink-3" aria-label="Suggested" />;
  return (
    <IconButton
      icon={Sparkles}
      size="xs"
      label="Suggested. Click when it is right"
      onClick={() => session.confirm(open.map((l) => l.id))}
    />
  );
}

const Remove = ({ label, onClick }: { label: string; onClick: () => void }) => (
  <IconButton
    icon={X}
    label={label}
    size="xs"
    className="focus-visible:opacity-100 group-hover:opacity-100 pointer-fine:opacity-0"
    onClick={onClick}
  />
);

function End({ id, describe, wide }: { id: string; describe: Describe; wide?: boolean }) {
  const classes = useClasses();
  const numbers = useNumbers();
  const written = useWritten();
  const label = useEditor((s) => s.labels.get(id));
  const owner = label && classes.get(label.class_id);
  const said = label && (describe ?? written)(label);
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5 whitespace-nowrap", wide && "flex-1")}>
      <Swatch color={owner?.color ?? "var(--ink-4)"} />
      {said ? (
        <span className="min-w-0 truncate" title={owner?.name}>
          {said}
        </span>
      ) : (
        <span className="min-w-0 truncate">
          {owner?.name} <span className="num text-ink-3">{numbers.get(id)}</span>
        </span>
      )}
    </span>
  );
}

// --- Which relation it is --------------------------------------------------------------------

const KEPT = "oa-relations";
const MOST = 80;
/** What was chosen last, the newest first: a relation, and the classes it joined. */
const lately = (): string[] => JSON.parse(localStorage.getItem(KEPT) ?? "[]") as string[];

/**
 * The list of relations next to the pointer, when several fit the two labels somebody linked. The
 * one that joined labels of these classes last is on top, so Enter is often all it takes.
 */
function Choice({
  describe,
  changing,
  onChanged,
}: {
  describe: Describe;
  /** A link that gets another relation, instead of the two labels that were just clicked. */
  changing: Link | null;
  onChanged: () => void;
}) {
  const session = useSession();
  const fresh = useEditor((s) => s.asking);
  const labels = useEditor((s) => s.labels);
  const classes = useClasses();
  const touch = useMedia("(pointer: coarse)");
  const [turned, setTurned] = useState(false);
  const last = useRef({ x: window.innerWidth / 2, y: window.innerHeight / 3 });
  useEffect(() => {
    const note = ({ clientX: x, clientY: y }: PointerEvent) => {
      last.current = { x, y };
    };
    window.addEventListener("pointerdown", note, true);
    window.addEventListener("pointerup", note, true);
    return () => {
      window.removeEventListener("pointerdown", note, true);
      window.removeEventListener("pointerup", note, true);
    };
  }, []);
  const asked = changing?.data ?? fresh;
  const [from, to] = asked ? [asked.source, asked.target] : ["", ""];
  const ways = useMemo(() => {
    const between = (a: string, b: string) =>
      session.relationsBetween(a, b).filter((r) => r.means !== "same" || changing === null);
    return [between(from, to), between(to, from)] as const;
  }, [session, from, to, changing]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: every question starts the way it was clicked
  useEffect(() => setTurned(!ways[0].length), [asked, ways]);
  const none = !!asked && !ways[0].length && !ways[1].length;
  useEffect(() => {
    if (!none) return;
    const name = (id: string) => classes.get(session.state.labels.get(id)?.class_id ?? "")?.name;
    toast(`No relation of the label schema joins ${name(from)} and ${name(to)}`);
    session.store.setState({ asking: null });
  }, [none, session, classes, from, to]);

  const [source, target] = turned ? [to, from] : [from, to];
  const kinds = [source, target].map((id) => labels.get(id)?.class_id).join(" ");
  // biome-ignore lint/correctness/useExhaustiveDependencies: what was chosen lately matters when it opens
  const options = useMemo((): Option[] => {
    const recent = lately();
    const rank = (id: string) => {
      const here = recent.indexOf(`${id} ${kinds}`);
      const anywhere = recent.findIndex((r) => r.startsWith(`${id} `));
      return here >= 0 ? here : anywhere >= 0 ? MOST + anywhere : 2 * MOST;
    };
    const there = new Set(session.linksBetween(source, target).map((l) => l.class_id));
    return ways[turned ? 1 : 0]
      .map((r) => ({
        value: r.id,
        text: r.name,
        note: there.has(r.id) ? (
          "there already"
        ) : r.means === "same" ? (
          <Kbd keys="shift+r" />
        ) : undefined,
        disabled: there.has(r.id),
        rank: there.has(r.id) ? 9 * MOST : r.means === "same" ? 8 * MOST : rank(r.id),
      }))
      .sort((a, b) => a.rank - b.rank);
  }, [asked, ways, turned, kinds, source, target]);

  const close = () => {
    session.store.setState({ asking: null });
    onChanged();
  };
  const pick = (id: string) => {
    const kept = `${id} ${kinds}`;
    localStorage.setItem(
      KEPT,
      JSON.stringify([kept, ...lately().filter((r) => r !== kept)].slice(0, MOST)),
    );
    if (changing) session.update(changing.id, { class_id: id, data: { source, target } });
    else if (ways[0].concat(ways[1]).find((r) => r.id === id)?.means === "same")
      session.join([source, target]);
    else session.linkAs(id, source, target);
    close();
  };
  if (!asked || none) return null;
  const { x, y } = last.current;
  return (
    <Popover
      open
      onOpenChange={(open) => !open && close()}
      className="flex w-80 flex-col p-0"
      trigger={
        <span
          aria-hidden
          className="pointer-events-none fixed size-0"
          style={{ left: x, top: y }}
        />
      }
    >
      <div
        className="flex min-h-0 flex-col"
        onKeyDownCapture={(e) => {
          if (e.key !== "Tab" || !ways[turned ? 0 : 1].length) return;
          e.preventDefault();
          setTurned(!turned);
        }}
      >
        <div className="flex items-center gap-1.5 border-b py-1.5 pr-1.5 pl-4 text-small">
          <End id={source} describe={describe} />
          <ArrowRight className="size-3 shrink-0 text-ink-3" aria-hidden />
          <End id={target} describe={describe} />
          <span className="flex-1" />
          {ways[turned ? 0 : 1].length > 0 && (
            <IconButton
              icon={ArrowLeftRight}
              label="The other way round"
              keys="tab"
              size="xs"
              onMouseDown={(e) => e.preventDefault()} // the caret stays in the field below
              onClick={() => setTurned(!turned)}
            />
          )}
        </div>
        <OptionList
          className="max-h-72"
          placeholder="Which relation is it?"
          autoFocus={!touch}
          options={options}
          onPick={pick}
        />
      </div>
    </Popover>
  );
}
