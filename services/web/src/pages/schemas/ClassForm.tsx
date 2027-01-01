/** One class, or several at once: name, color, how it is marked, attributes, and what it is. */
import { Copy, Ellipsis, Minus, Plus, Square, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { api } from "@/api/client";
import { plural } from "@/lib/format";
import { useOrg } from "@/shell/me";
import { ReadAs, sentenceModelOf } from "@/shell/Sentences";
import {
  Checkbox,
  Combobox,
  IconButton,
  Input,
  Menu,
  MODALITIES,
  Swatch,
  Textarea,
  TextButton,
} from "@/ui";
import { Attributes } from "./Attributes";
import { lookalike, nextColors } from "./colors";
import {
  Fold,
  FormHead,
  FormPart,
  Tools,
  useDesigner,
  useProblem,
  useRemove,
  useSettle,
  Wrong,
} from "./designer";
import { useDraft, useDraftState } from "./draft";
import { familyOf, idFor, idsIn, KINDS_OF, type Kind, numberUpTo, type ObjectClass } from "./edits";
import { ColorButton } from "./fields";
import { Joints } from "./Joints";
import { KINDS } from "./kinds";

export function ClassForm({ ids }: { ids: ReadonlySet<string> }) {
  const all = useDraftState((s) => s.schema.classes);
  const classes = useMemo(() => all.filter((c) => ids.has(c.id)), [all, ids]);
  const first = classes[0];
  if (!first) return null;
  return classes.length === 1 ? (
    // Its id follows its name, and must not take the focus away.
    <One key={all.indexOf(first)} item={first} index={all.indexOf(first)} />
  ) : (
    <Many classes={classes} ids={ids} />
  );
}

function One({ item, index }: { item: ObjectClass; index: number }) {
  const draft = useDraft();
  const settle = useSettle();
  const { show } = useDesigner();
  const remove = useRemove();
  const all = useDraftState((s) => s.schema.classes);
  const others = all.filter((c) => c.id !== item.id);
  const at = `classes.${index}`;
  const nameWrong = useProblem(`${at}.name`);
  const idWrong = useProblem(`${at}.id`);
  const nameProblem = nameWrong ?? idWrong;
  const parentProblem = useProblem(`${at}.parent`);
  const marks = others.filter((c) => c.kinds.length); // nobody sees the color of a heading
  const double = item.kinds.length && marks.length < 60 ? lookalike(item.color, marks) : null;
  // Two people can each have sentences, below a heading with their name.
  const twin = others.find(
    (c) =>
      c.name.trim().toLowerCase() === item.name.trim().toLowerCase() &&
      (c.parent ?? null) === (item.parent ?? null),
  );
  const edit = (part: Partial<ObjectClass>, key?: string) =>
    draft.update("classes", item.id, (c) => ({ ...(c as ObjectClass), ...part }), key);
  const below = useMemo(() => familyOf(all, [item.id]), [all, item.id]);
  const problem =
    nameProblem ??
    (item.name.trim() && twin
      ? "Another class has the same name. To merge them, remove one and publish. You can then give its labels to the other"
      : undefined);

  const copy = () => {
    const name = `${item.name} copy`;
    const id = idFor(name, idsIn(draft.schema));
    const [color] = nextColors(
      all.map((c) => c.color),
      1,
    );
    draft.change((s) => {
      const place = s.classes.findIndex((c) => c.id === item.id) + 1;
      const made = { ...item, id, name, color: color! };
      return { ...s, classes: [...s.classes.slice(0, place), made, ...s.classes.slice(place)] };
    });
    show("classes", id);
  };

  return (
    <>
      <FormHead>
        <div className="flex items-center gap-2">
          {item.kinds.length > 0 && (
            <ColorButton
              label={`Color of ${item.name}`}
              color={item.color}
              others={others.map((c) => c.color)}
              onChange={(color) => edit({ color }, `color:${item.id}`)}
            />
          )}
          <Input
            data-name
            aria-label="Name of the class"
            aria-invalid={!!problem || undefined}
            placeholder="Name of the class"
            value={item.name}
            onChange={(e) => edit({ name: e.target.value }, `name:classes:${item.id}`)}
            onBlur={() => settle("classes", item.id)}
            className="font-medium"
          />
          <Menu
            trigger={<IconButton icon={Ellipsis} size="md" label="More for this class" />}
            items={[
              { label: "Duplicate", icon: Copy, onSelect: copy },
              {
                label: "Remove",
                icon: Trash2,
                danger: true,
                onSelect: () => remove("classes", new Set([item.id])),
              },
            ]}
          />
        </div>
        <Wrong>{problem}</Wrong>
        {double && (
          <p className="mt-2 flex flex-wrap items-center gap-x-1.5 text-ink-2 text-small">
            <Swatch color={item.color} />
            <Swatch color={double.color} />
            Some people cannot tell this color from “{double.name}”.
            <TextButton
              onClick={() =>
                edit({
                  color: nextColors(
                    others.map((c) => c.color),
                    1,
                  )[0]!,
                })
              }
            >
              Choose another
            </TextButton>
          </p>
        )}
      </FormHead>
      <Kinds classes={[item]} at={at} hasMore={below.size > 1} />
      <LiesIn item={item} at={at} onChange={edit} />
      {item.kinds.includes("keypoints") && <Joints item={item} at={at} />}
      {item.interchangeable && <Numbered heading={item} />}
      {item.kinds.length > 0 && <Attributes classes={[item]} at={at} />}
      <Fold title="Description" value={item.description || "None"} empty={!item.description}>
        <Textarea
          rows={3}
          aria-label="Description"
          placeholder="What counts as this and what does not, for the people who label"
          value={item.description ?? ""}
          onChange={(e) => edit({ description: e.target.value || null }, `description:${item.id}`)}
          className="px-2.5 py-1.5 text-small"
        />
      </Fold>
      {item.kinds.length > 0 && (
        <Fold
          title="Words for models"
          value={item.words?.length ? item.words.join(", ") : "Its name"}
          empty={!item.words?.length}
        >
          <WordsForModels item={item} onChange={(words) => edit({ words }, `words:${item.id}`)} />
        </Fold>
      )}
      {others.length > 0 && (
        <Fold
          title="Belongs to"
          value={others.find((c) => c.id === item.parent)?.name ?? "No other class"}
          empty={!item.parent}
          problem={parentProblem}
        >
          <Combobox
            aria-label="Belongs to"
            className="h-9 text-small"
            value={item.parent ?? "none"}
            onChange={(parent) => edit({ parent: parent === "none" ? null : parent })}
            options={[
              { value: "none", text: "No other class" },
              ...others
                .filter((c) => !below.has(c.id) || c.id === item.parent)
                .map((c) => ({ value: c.id, text: c.name })),
            ]}
          />
          <Wrong>{parentProblem}</Wrong>
        </Fold>
      )}
    </>
  );
}

/** The class of stretches in which those of this one lie, such as the sentence of a word. */
function LiesIn({
  item,
  at,
  onChange,
}: {
  item: ObjectClass;
  at: string;
  onChange: (part: Partial<ObjectClass>) => void;
}) {
  const { classes } = useDraft().schema;
  const { modality } = useDesigner();
  const problem = useProblem(`${at}.within`);
  const inside = new Set([item.id]);
  for (const _ of classes)
    for (const c of classes) if (c.within && inside.has(c.within)) inside.add(c.id);
  const offered = classes.filter(
    (c) => c.kinds.includes("segment") && !c.bands && !c.moments && !inside.has(c.id),
  );
  const isStretch = item.kinds.includes("segment") && !item.bands;
  if (modality !== "audio" || !isStretch || !(offered.length || item.within)) return null;
  const headingOf = (c: ObjectClass) => classes.find((h) => h.id === c.parent)?.name;
  const upper = classes.find((c) => c.id === item.within);
  return (
    <FormPart title="Lies in">
      <div className="space-y-2 pointer-coarse:space-y-3">
        <Combobox
          aria-label="Lies in"
          className="h-9 text-small"
          value={item.within ?? "none"}
          onChange={(within) =>
            onChange(within === "none" ? { within: null, fills: false } : { within })
          }
          options={[
            { value: "none", text: "Nothing, it stands by itself" },
            ...offered.map((c) => ({ value: c.id, text: c.name, note: headingOf(c) })),
          ]}
        />
        {upper && !item.moments && (
          <Checkbox checked={!!item.fills} onChange={(fills) => onChange({ fills })}>
            <span className="text-small">
              They fill each {upper.name || "one"} without gaps, as sounds fill a word
            </span>
          </Checkbox>
        )}
        <Wrong>{problem}</Wrong>
      </div>
    </FormPart>
  );
}

/** What models look for, one wording in each line, when that is not the name. */
function WordsForModels({
  item,
  onChange,
}: {
  item: ObjectClass;
  onChange: (words: string[]) => void;
}) {
  const [typed, setTyped] = useState((item.words ?? []).join("\n"));
  const { data: models } = api.useQuery(
    "get",
    "/orgs/{org_id}/models",
    { params: { path: { org_id: useOrg().id } } },
    { enabled: item.kinds.some((kind) => AREAS.includes(kind)), staleTime: 60_000 },
  );
  return (
    <>
      <Textarea
        rows={2}
        aria-label="Words for models"
        placeholder={item.name}
        value={typed}
        onChange={(e) => {
          setTyped(e.target.value);
          const lines = e.target.value.split("\n").map((line) => line.trim());
          const words = new Map(lines.filter(Boolean).map((word) => [word.toLowerCase(), word]));
          onChange([...words.values()].slice(0, MOST_WORDS));
        }}
        className="px-2.5 py-1.5 text-small"
      />
      <ReadAs
        words={item.words?.length ? item.words : [item.name]}
        by={sentenceModelOf(models ?? [])}
        className="mt-1.5"
      />
      <p className="mt-1.5 text-ink-3 text-small">
        One in each line, up to {MOST_WORDS}. A model that finds things by name looks for all of
        them, and for the name only when it is one of them. People do not see this.
      </p>
    </>
  );
}

const AREAS: readonly Kind[] = ["bbox", "polygon", "mask"]; // what models find in pictures
const MOST_WORDS = 5; // as on the server
const MOST = 99;
const SHORTEST_PART = 100; // ms, as on the server
const USUAL_PART = 30_000; // ms, of a night of sleep

/** How many numbered classes there may be, and what is asked about each of them. */
function Numbered({ heading }: { heading: ObjectClass }) {
  const draft = useDraft();
  const all = useDraftState((s) => s.schema.classes);
  const own = useMemo(() => all.filter((c) => c.parent === heading.id), [all, heading.id]);
  const [typed, setTyped] = useState<string | null>(null);
  if (!own.length) return null;
  const set = (count: number) => draft.change((s) => numberUpTo(s, heading.id, count));
  const finish = () => {
    const count = Math.round(Number(typed));
    if (count >= 1) set(Math.min(MOST, count));
    setTyped(null);
  };
  return (
    <>
      <FormPart title="How many there can be">
        <div className="flex items-center gap-2">
          <IconButton
            icon={Minus}
            label="One less"
            size="sm"
            variant="secondary"
            disabled={own.length < 2}
            onClick={() => set(own.length - 1)}
          />
          <Input
            size="sm"
            inputMode="numeric"
            aria-label={`How many of “${heading.name}” there can be`}
            className="num w-14 px-0 text-center"
            value={typed ?? own.length}
            onChange={(e) => setTyped(e.target.value.replace(/\D/g, ""))}
            onFocus={(e) => e.target.select()}
            onBlur={() => typed !== null && finish()}
            onKeyDown={(e) => e.key === "Enter" && finish()}
          />
          <IconButton
            icon={Plus}
            label="One more"
            size="sm"
            variant="secondary"
            disabled={own.length >= MOST}
            onClick={() => set(own.length + 1)}
          />
          <span className="min-w-0 truncate pl-1 text-ink-3 text-small">
            {own[0]!.name} to {own.at(-1)!.name}
          </span>
        </div>
      </FormPart>
      <Attributes classes={own} />
    </>
  );
}

/** Sound that is labeled in parts of the same length. It is the same for all classes. */
function PartLength() {
  const draft = useDraft();
  const length = useDraftState((s) => s.schema.part_ms);
  const [typed, setTyped] = useState<string | null>(null);
  const change = (text: string) => {
    setTyped(text);
    const seconds = Number(text.replace(",", "."));
    const part_ms = text.trim() ? Math.round(seconds * 1000) : null;
    if (part_ms === null || part_ms >= SHORTEST_PART)
      draft.change((s) => ({ ...s, part_ms }), "part_ms");
  };
  return (
    <FormPart title="Length of a part">
      <div className="flex items-center gap-2 text-small">
        <Input
          size="sm"
          inputMode="decimal"
          aria-label="Length of a part, in seconds"
          placeholder="Any"
          className="num w-18"
          value={typed ?? (length ? String(length / 1000) : "")}
          onChange={(e) => change(e.target.value)}
          onBlur={() => setTyped(null)}
        />
        seconds
      </div>
      <p className="mt-1.5 text-ink-3 text-small">
        For all classes. People label one part after the other, such as the half minutes of a night.
      </p>
    </FormPart>
  );
}

/**
 * Whether a class is for whole parts, such as a stage of sleep, or for what happens in between. The
 * parts of all classes have the same length.
 */
function Whole({ classes }: { classes: ObjectClass[] }) {
  const draft = useDraft();
  const all = useDraftState((s) => s.schema.classes);
  const every = useDraftState((s) => s.schema.part_ms);
  const [typed, setTyped] = useState<string | null>(null);
  const lengthOf = (c: ObjectClass) => c.part_ms ?? every ?? null;
  const ids = new Set(classes.map((c) => c.id));
  const isWhole = classes.every((c) => lengthOf(c) !== null);
  const length = all.map((c) => (c.moments ? null : lengthOf(c))).find((ms) => ms) ?? USUAL_PART;
  /** Writes it with each class, where a length for all would say it of the others too. */
  const change = (next: (c: ObjectClass) => number | null) =>
    draft.change(
      (s) => ({
        ...s,
        part_ms: null,
        classes: s.classes.map((c) =>
          c.kinds.includes("segment") && !c.moments ? { ...c, part_ms: next(c) } : c,
        ),
      }),
      "part_ms",
    );
  return (
    <FormPart title="Length">
      <Checkbox
        checked={isWhole}
        onChange={(on) => change((c) => (ids.has(c.id) ? (on ? length : null) : lengthOf(c)))}
      >
        <span className="text-small">
          Whole parts, one after the other, such as the half minutes of a night
        </span>
      </Checkbox>
      {isWhole && (
        <>
          <div className="mt-2.5 flex items-center gap-2 text-small">
            <Input
              size="sm"
              inputMode="decimal"
              aria-label="Length of a part, in seconds"
              className="num w-18"
              value={typed ?? String(length / 1000)}
              onChange={(e) => {
                setTyped(e.target.value);
                const ms = Math.round(Number(e.target.value.replace(",", ".")) * 1000);
                if (ms >= SHORTEST_PART) change((c) => (lengthOf(c) === null ? null : ms));
              }}
              onBlur={() => setTyped(null)}
            />
            seconds
          </div>
          <p className="mt-1.5 text-ink-3 text-small">The same for all classes with whole parts.</p>
        </>
      )}
    </FormPart>
  );
}

function Many({ classes, ids }: { classes: ObjectClass[]; ids: ReadonlySet<string> }) {
  const draft = useDraft();
  const remove = useRemove();
  const all = useDraftState((s) => s.schema.classes);
  const family = useMemo(() => familyOf(all, ids), [all, ids]);
  const parents = new Set(classes.map((c) => c.parent ?? "none"));
  return (
    <>
      <FormHead>
        <div className="flex items-start gap-2">
          <h2 className="min-w-0 flex-1 font-[620] text-heading">
            {plural(classes.length, "class", "classes")}
          </h2>
          <IconButton icon={Trash2} label="Remove them" onClick={() => remove("classes", ids)} />
        </div>
        <p className="mt-1 line-clamp-2 text-ink-3 text-small">
          {classes.map((c) => c.name).join(", ")}
        </p>
      </FormHead>
      <Kinds classes={classes} />
      <Attributes classes={classes} />
      <FormPart title="Belong to">
        <Combobox
          aria-label="Belong to"
          className="h-9 text-small"
          placeholder="Different classes"
          value={parents.size === 1 ? [...parents][0]! : null}
          onChange={(parent) =>
            draft.update("classes", ids, (c) => ({
              ...(c as ObjectClass),
              parent: parent === "none" ? null : parent,
            }))
          }
          options={[
            { value: "none", text: "No other class" },
            ...all.filter((c) => !family.has(c.id)).map((c) => ({ value: c.id, text: c.name })),
          ]}
        />
      </FormPart>
      <FormPart title="Colors">
        <TextButton
          className="text-small"
          onClick={() => {
            const rest = all.filter((c) => !ids.has(c.id)).map((c) => c.color);
            const fresh = nextColors(rest, classes.length);
            const color = new Map(classes.map((c, i) => [c.id, fresh[i]!]));
            draft.update("classes", ids, (c) => ({
              ...(c as ObjectClass),
              color: color.get(c.id)!,
            }));
          }}
        >
          Give them colors that are easy to tell apart
        </TextButton>
      </FormPart>
    </>
  );
}

function Kinds({
  classes,
  at,
  hasMore = false,
}: {
  classes: ObjectClass[];
  at?: string;
  /** Other classes belong to it, so it can be a heading for them. */
  hasMore?: boolean;
}) {
  const draft = useDraft();
  const { modality } = useDesigner();
  const problem = useProblem(`${at}.kinds`);
  const used = new Set(classes.flatMap((c) => c.kinds));
  const here = KINDS_OF[modality];
  const offered = [...here, ...[...used].filter((k) => !here.includes(k))];
  const edit = (part: Partial<ObjectClass>) =>
    draft.update("classes", new Set(classes.map((c) => c.id)), (c) => ({
      ...(c as ObjectClass),
      ...part,
    }));
  const all = (test: (c: ObjectClass) => boolean | undefined) => classes.every(test);
  const isHeading = all((c) => !c.kinds.length);
  const heading = hasMore && (
    <Checkbox
      checked={isHeading}
      onChange={(on) =>
        edit(on ? { kinds: [], attributes: [], skeleton: null } : { kinds: [here[0]!] })
      }
    >
      <span className="text-small">Only a heading for the classes below it</span>
    </Checkbox>
  );
  if (isHeading && hasMore)
    return (
      <FormPart title="Marked as">
        <div className="space-y-2 pointer-coarse:space-y-3">
          {heading}
          <Checkbox
            checked={!!all((c) => c.interchangeable)}
            onChange={(interchangeable) => edit({ interchangeable })}
          >
            <span className="text-small">
              Its classes only tell things apart, such as Speaker 1 and Speaker 2
              <span className="mt-0.5 block text-ink-3">
                People see those in use and one more. Who gets which number does not matter.
              </span>
            </span>
          </Checkbox>
        </div>
      </FormPart>
    );
  // Words are marked as words and nothing else, so there is nothing to choose.
  if (offered.length === 1 && classes.every((c) => c.kinds.length === 1)) {
    const length =
      modality === "audio" ? (
        <PartLength />
      ) : modality === "series" && !all((c) => c.moments) ? (
        <Whole classes={classes} />
      ) : null;
    if (modality === "series")
      return (
        <>
          <FormPart title="Marked as">
            <div className="space-y-2 pointer-coarse:space-y-3">
              <Checkbox checked={!!all((c) => c.moments)} onChange={(moments) => edit({ moments })}>
                <span className="text-small">
                  Moments, such as a heartbeat. One click marks one, instead of a stretch of time
                </span>
              </Checkbox>
              {heading}
            </div>
          </FormPart>
          {length}
        </>
      );
    if (modality === "audio")
      return (
        <>
          <FormPart title="Marked as">
            <div className="space-y-2 pointer-coarse:space-y-3">
              <Checkbox
                checked={!!all((c) => c.moments)}
                onChange={(moments) => edit(moments ? { moments, bands: false } : { moments })}
              >
                <span className="text-small">
                  Moments, such as a tone or a click. One press marks one, instead of a stretch of
                  time
                </span>
              </Checkbox>
              <Checkbox
                checked={!!all((c) => c.bands)}
                onChange={(bands) =>
                  edit(bands ? { bands, moments: false, within: null, fills: false } : { bands })
                }
              >
                <span className="text-small">
                  Boxes on the spectrogram, such as the call of a bird, with a lowest and a highest
                  frequency
                </span>
              </Checkbox>
              {heading}
            </div>
          </FormPart>
          {length}
        </>
      );
    return (
      <>
        {heading && <FormPart title="Marked as">{heading}</FormPart>}
        {length}
      </>
    );
  }
  const strange = [...used].filter((k) => !here.includes(k));
  const toggle = (kind: Kind) => {
    const on = classes.every((c) => c.kinds.includes(kind));
    draft.update("classes", new Set(classes.map((c) => c.id)), (thing) => {
      const c = thing as ObjectClass;
      const kinds = on
        ? c.kinds.filter((k) => k !== kind)
        : [...c.kinds.filter((k) => k !== kind), kind];
      return { ...c, kinds };
    });
  };
  return (
    <FormPart title="Marked as">
      <Tools
        label="Marked as"
        isOn={(kind) => classes.every((c) => c.kinds.includes(kind))}
        onPick={toggle}
        options={offered.map((kind) => {
          const on = classes.filter((c) => c.kinds.includes(kind)).length;
          const { name, icon } = KINDS[kind] ?? { name: kind, icon: Square };
          return {
            value: kind,
            name,
            icon,
            ...(on > 0 && on < classes.length && { count: on }),
          };
        })}
      />
      {strange.length > 0 && (
        <p className="mt-2 text-ink-3 text-small">
          {strange.map((k) => KINDS[k]?.name).join(" and ")} cannot be drawn on{" "}
          {MODALITIES[modality].name.toLowerCase()}, which you try it on at the moment.
        </p>
      )}
      <Wrong>{problem}</Wrong>
      <div className="mt-3 space-y-2 empty:hidden pointer-coarse:space-y-3">
        {(modality === "image" || modality === "video") && used.size > 0 && !used.has("mask") && (
          <Checkbox
            checked={!!all((c) => c.beyond_edges)}
            onChange={(beyond_edges) => edit({ beyond_edges })}
          >
            <span className="text-small">
              Can go beyond the edge of the picture, for things that are partly outside
            </span>
          </Checkbox>
        )}
        {modality === "document" && used.has("bbox") && (
          <Checkbox checked={!!all((c) => c.snaps !== false)} onChange={(snaps) => edit({ snaps })}>
            <span className="text-small">Boxes close in on the words inside them</span>
          </Checkbox>
        )}
        {heading}
      </div>
    </FormPart>
  );
}
