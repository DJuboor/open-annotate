/** The keyboard in a text: a cursor that moves over words, and the ends of labels. */
import { plural } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { toast } from "@/ui";
import { useEditor, useSession } from "../context";
import { say } from "../say";
import type { EditorSession } from "../session";
import { isSuggestion, type Label, newId } from "../types";
import { inOrder, mark, markingOf, partOf, type Span, setCursor, useMarking } from "./marking";
import type { Passage, Range } from "./passage";
import { measure, placeAt } from "./pieces";

const spanIn = (label: Label | undefined, part: string): Span | null =>
  label?.kind === "span" && partOf(label) === part ? label : null;

/** A suggestion that nobody has checked. */
const isOpen = (label: Span | null) => !!label && isSuggestion(label);

export function useTextKeys(part: string, passage: Passage): void {
  const session = useSession();
  const marking = markingOf(session);
  const readOnly = useEditor((s) => s.readOnly);
  const hasClasses = useEditor(
    (s) => s.workspace.label_schema.classes?.some((c) => c.kinds.includes("span")) ?? false,
  );
  const cursorPart = useMarking((s) => s.cursor?.part);
  const selectedPart = useEditor((s) => {
    const label = s.labels.get([...s.selected].at(-1) ?? "");
    return label?.kind === "span" ? partOf(label) : undefined;
  });
  const firstPart = useMarking((s) => inOrder(s.texts)[0]?.[0]);
  const mine = (cursorPart ?? selectedPart ?? firstPart) === part;
  const busy = cursorPart !== undefined || selectedPart !== undefined;

  const cursor = () => marking.getState().cursor;
  const selected = () => {
    const { selected, labels } = session.state;
    return selected.size === 1 ? spanIn(labels.get([...selected][0]!), part) : null;
  };
  /** The words that keys act on: under the cursor, or of the selected label. */
  const here = (): Range | null => {
    const label = selected();
    return cursor() ?? (label && passage.unitsOf(label.data));
  };

  const walk = (right: boolean) => {
    const at = here();
    const step = right === passage.isRtl(at?.start ?? 0) ? -1 : 1;
    const next = passage.word(at ? (step > 0 ? at.end : at.start) : 0, at ? step : 1);
    if (next) return setCursor(session, { part, ...next });
    // On to the next text, where a chat has several.
    const texts = inOrder(marking.getState().texts);
    const [beside, other] = texts[texts.findIndex(([p]) => p === part) + step] ?? [];
    const word = other?.passage.word(step > 0 ? 0 : other.passage.text.length, step);
    if (beside !== undefined && word) setCursor(session, { part: beside, ...word });
  };

  const stretch = (side: "start" | "end", right: boolean, by: "stretch" | "nudge" = "stretch") => {
    const at = here();
    if (!at) return walk(right);
    const next = passage[by](at, side, right === passage.isRtl(at.start) ? -1 : 1);
    if (next === at) return;
    if (cursor()) return setCursor(session, { part, start: next.start, end: next.end });
    const label = selected()!;
    const data = passage.moved(label.data, next);
    session.update(label.id, { data }, `stretch:${label.id}`);
  };

  /** To the word that stands one line above or below. */
  const climb = (step: 1 | -1) => {
    const at = here();
    const root = marking.getState().texts.get(part)?.element;
    const index = at && passage.blockAt(at.start);
    const block = root?.querySelector<HTMLElement>(`[data-block="${index}"]`);
    const word = block && measure(block, at!)[0];
    if (!at || !word) return;
    const box = block.getBoundingClientRect();
    const line = Number.parseFloat(getComputedStyle(block).lineHeight);
    for (let k = 1; k <= 3; k++) {
      const y = box.top + word.y + word.h / 2 + step * line * k;
      const place = placeAt(box.left + word.x + 2, y);
      const next = place?.part === part ? place.unit : null;
      const near =
        next !== null && (passage.wordAt(next) ?? passage.word(next, -1) ?? passage.word(next, 1));
      if (near && (step > 0 ? near.start > at.start : near.start < at.start))
        return setCursor(session, { part, start: near.start, end: near.end });
    }
  };

  const everywhere = () => {
    const label = selected();
    if (label) labelEverywhere(session, label);
  };

  /** To the next label in the order of the text. */
  const hop = (step: 1 | -1) => {
    const { labels, hidden } = session.state;
    const spans = [...labels.values()]
      .filter((l): l is Span => spanIn(l, part) !== null)
      .filter((l) => !hidden.has(l.id) && !hidden.has(l.class_id))
      .sort((a, b) => a.data.start - b.data.start || a.data.end - b.data.end);
    const chosen = selected();
    let index = chosen ? spans.findIndex((l) => l.id === chosen.id) + step : -1;
    if (!chosen) {
      const at = cursor()?.start ?? 0;
      const after = spans.findIndex((l) => passage.unitsOf(l.data).start >= at);
      index = step > 0 ? after : (after < 0 ? spans.length : after) - 1;
    }
    const next = spans.at(index < 0 ? index : index % spans.length);
    if (!next) return;
    marking.setState({ cursor: null, near: null });
    session.select([next.id]);
  };

  const arrow = (
    keys: [forward: string, back: string],
    label: [string, string],
    run: (right: boolean) => void,
  ) =>
    keys.map((key, i) => ({
      keys: key,
      label: label[i],
      group: "Text",
      repeat: true,
      run: () => run(i === 0),
    }));

  useShortcuts(
    [
      { keys: "tab", label: "Next label", group: "Text", repeat: true, run: () => hop(1) },
      {
        keys: "shift+tab",
        label: "Previous label",
        group: "Text",
        repeat: true,
        run: () => hop(-1),
      },
    ],
    mine && hasClasses,
  );
  useShortcuts(
    [
      ...arrow(["arrowright", "arrowleft"], ["Word to the right", "Word to the left"], walk),
      ...arrow(
        ["shift+arrowright", "shift+arrowleft"],
        ["Move the end to the right", "Move the end to the left"],
        (right) => stretch("end", right),
      ),
      ...arrow(
        ["shift+alt+arrowright", "shift+alt+arrowleft"],
        ["Move the start to the right", "Move the start to the left"],
        (right) => stretch("start", right),
      ),
      {
        keys: ["shift+mod+arrowleft", "shift+mod+arrowright"],
        label: "Move the end by one letter",
        group: "Text",
        repeat: true,
        run: (event) => stretch("end", event.key === "ArrowRight", "nudge"),
      },
      {
        keys: ["shift+mod+alt+arrowleft", "shift+mod+alt+arrowright"],
        label: "Move the start by one letter",
        group: "Text",
        repeat: true,
        run: (event) => stretch("start", event.key === "ArrowRight", "nudge"),
      },
      {
        keys: "alt",
        label: "Choose single letters while you drag, as long as it is held",
        group: "Text",
        when: () => false, // the mouse looks at this key itself
        run() {},
      },
    ],
    mine && hasClasses && !readOnly,
  );
  useShortcuts(
    [
      ...arrow(["arrowdown", "arrowup"], ["Word below", "Word above"], (down) =>
        climb(down ? 1 : -1),
      ),
      {
        keys: "enter",
        label: part ? "Label these words, or say that a suggestion is right" : "Label these words",
        group: "Text",
        // A chat has no bar that says so of a suggestion, and goes on from there.
        when: () => !!cursor() || part !== "",
        run: (event) => {
          const button = (event.target as Element | null)?.closest?.("button, a");
          const at = cursor();
          if (button) (button as HTMLElement).click();
          else if (at) {
            // Before anybody chose a class, the classes come to the words.
            marking.setState({ near: mark(session, part, passage, at) ? null : "mouse" });
          } else if (isOpen(selected())) {
            session.confirm(session.state.selected);
            hop(1);
          }
        },
      },
      { keys: "a", label: "Label the same words everywhere", group: "Text", run: everywhere },
      {
        keys: ["delete", "backspace"],
        label: "Delete the label",
        group: "Editing",
        run: () => {
          const label = selected();
          const at = label && passage.unitsOf(label.data);
          session.remove(session.state.selected);
          // Removing a suggestion may have led to the next one.
          if (at && !session.state.selected.size) setCursor(session, { part, ...at });
        },
      },
      {
        keys: "escape",
        run: () => (cursor() ? setCursor(session, null) : session.select([])),
      },
    ],
    mine && hasClasses && !readOnly && busy,
  );
  useShortcuts([{ keys: "escape", run: () => session.select([]) }], mine && readOnly && busy);
}

/**
 * Gives the same class to every other place in the text with the same words. Where labels can be
 * the same thing, all of these are.
 */
export function labelEverywhere(session: EditorSession, label: Label): void {
  if (label.kind !== "span") return;
  const part = partOf(label);
  const passage = markingOf(session).getState().texts.get(part)?.passage;
  if (!passage) return;
  const others = [...session.state.labels.values()].flatMap((l) => spanIn(l, part) ?? []);
  const all = passage.same(passage.unitsOf(label.data)).map((r) => passage.pointsOf(r));
  const there = others.filter(
    ({ class_id, data }) =>
      class_id === label.class_id && all.some((r) => r.start === data.start && r.end === data.end),
  );
  // Not where somebody chose another class, and not "Ada" in a longer "Ada Lovelace".
  const places = all.filter((r) =>
    others.every(({ class_id, data }) =>
      class_id === label.class_id
        ? data.end <= r.start || data.start >= r.end
        : data.start !== r.start || data.end !== r.end,
    ),
  );
  const made = places.map((place): Label => {
    const data = { ...label.data, ...place };
    return { ...label, id: newId(), data, source: "human", confidence: null, edited: false };
  });
  const together = `everywhere:${label.id}:${Date.now()}`;
  session.change((draft) => {
    for (const one of made) draft.put(one);
  }, together);
  const { labels } = session.state;
  const joined = session.join(
    [label, ...there, ...made].map((l) => l.id),
    together,
  );
  if (labels === session.state.labels && !made.length) {
    toast("These words are not anywhere else, or labeled already");
    return;
  }
  const more = made.length
    ? `Labeled ${plural(made.length, "more place")}${joined ? " as the same thing" : ""}`
    : `Joined ${plural(there.length + 1, "place")} as the same thing`;
  say(session, more, { undo: true });
}
