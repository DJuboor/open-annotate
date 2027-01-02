/** The keyboard of the chat editor: digits for whatever is in focus, and ways to move around. */
import { useEffect, useMemo, useRef, useState } from "react";
import type { Asked } from "@/lib/labels";
import { useShortcuts } from "@/lib/shortcuts";
import { useClasses, useEditor, useSession } from "../context";
import { Attributes, toggled, useChosen } from "../panels";
import { valueOfKey } from "../panels/answerKeys";
import { useClassRows } from "../panels/classList";
import { isInSight, onButton, useReadingKeys } from "../reading";
import { shownAttributes } from "../required";
import { markingOf, setCursor, useMarking } from "../text/marking";
import { Passage } from "../text/passage";
import { quoted } from "../text/TextEditor";
import type { Attribute, Label } from "../types";
import { letter, textAt } from "./content";
import { useChat, useLabeling } from "./context";
import { isWritten } from "./flow";
import { formatted as formattedText } from "./markdown";

const DIGITS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"];
/** In the chat or its sheet, or at what holds them, where the focus is when a task opens. */
export const inside = ({ target }: Pick<KeyboardEvent, "target">): boolean => {
  const at = target as HTMLElement;
  // A rubric that somebody writes has fields of its own to go through.
  if (at.closest("[data-criterion]")) return false;
  return !!(at.closest("[data-chat]") ?? at.querySelector("[data-chat]"));
};

/** Counts the texts that came and went, because the keys of the newest one would win otherwise. */
export function useTextChanges(): number {
  const texts = useMarking((s) => s.texts);
  const changes = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: every change of the texts counts
  return useMemo(() => ++changes.current, [texts]);
}

export function Keys({ differing }: { differing: ReadonlySet<string> }) {
  const { flow } = useChat();
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const labeling = useLabeling();
  const hasMinus = (question?: Asked): boolean =>
    question?.type === "rating" && valueOfKey(question, "-") !== undefined;
  // Elsewhere the minus makes the text smaller, and the list of shortcuts says so.
  const minus = useEditor((s) => !!s.workspace.label_schema.questions?.some(hasMinus));

  useEffect(() => {
    if (labeling) flow.away = true;
  }, [labeling, flow]);
  const stepped = useEditor((s) => s.stepped);
  useEffect(() => {
    if (stepped) flow.goToQuestion(stepped.key, false); // a caret there would take the next undo
  }, [stepped, flow]);
  // Going to a question lets go of labels: what is pressed next is an answer.
  useEffect(
    () =>
      flow.store.subscribe((now, before) => {
        if (now.move === before.move) return;
        if (session.state.selected.size) session.select([]);
        markingOf(session).setState({ cursor: null });
      }),
    [flow, session],
  );

  useShortcuts(
    [...DIGITS, ...(minus ? ["-"] : [])].map((keys) => ({
      keys,
      label: { 1: "First answer", 2: "Second answer, and so on" }[keys],
      group: "Questions",
      when: () => {
        const question = flow.asked?.question;
        return question?.type !== "ranking" && (keys !== "-" || hasMinus(question));
      },
      run: () => {
        // Nobody answers a question that they scrolled away from: it comes back first.
        const row = document.querySelector(`[data-ask="${CSS.escape(flow.asked?.key ?? "")}"]`);
        if (row && isInSight(row)) flow.press(keys);
        else flow.show();
      },
    })),
    !readOnly && !labeling,
  );
  // They come before other letters, such as the D that marks what differs between two responses.
  const letters = flow.ticks ? flow.parts.filter((p) => p.id.includes("responses/")).length : 0;
  useShortcuts(
    Array.from({ length: letters }, (_, i) => letter(i)).map((name, i) => ({
      keys: name.toLowerCase(),
      label: { 0: "Response A does this, or does not", 1: "Response B, and so on" }[i],
      group: "Questions",
      when: () => !!markOf(name),
      run: () => {
        const mark = markOf(name)!;
        const row = document.querySelector(`[data-ask="${CSS.escape(mark.key)}"]`);
        if (row && isInSight(row)) flow.tick(mark);
        else flow.show();
      },
    })),
    !readOnly && !labeling,
    true,
  );
  const markOf = (name: string) => {
    const part = flow.parts.filter((p) => p.name === name);
    return flow.rowOf(flow.asked).find((a) => part.some((p) => p.questions.includes(a)));
  };
  useShortcuts(
    [
      {
        keys: "tab",
        label: "Next question",
        group: "Questions",
        inFields: true,
        repeat: true,
        when: (e) => inside(e) && !!flow.neighbor(1),
        run: () => flow.tab(1),
      },
      {
        keys: "shift+tab",
        label: "Previous question",
        group: "Questions",
        inFields: true,
        repeat: true,
        when: (e) => inside(e) && !!flow.neighbor(-1),
        run: () => flow.tab(-1),
      },
      { keys: "arrowdown", repeat: true, run: () => flow.tab(1, false) },
      { keys: "arrowup", repeat: true, run: () => flow.tab(-1, false) },
      {
        // The word cursor starts in the text that is being read, not in the first one of the page.
        keys: "arrowright",
        when: () => !readOnly && !!textInFocus()?.passage.word(0, 1),
        run: () => {
          const text = textInFocus()!;
          setCursor(session, { part: text.part, ...text.passage.word(0, 1)! });
          text.reveal(0);
        },
      },
    ],
    !labeling,
  );
  const textInFocus = () => {
    const { texts } = markingOf(session).getState();
    // A step that only calls a tool has its first text in the result.
    const part = [...texts.keys()].find((t) => flow.partWith(t) === flow.part) ?? "";
    const text = texts.get(part);
    return text && { ...text, part };
  };
  useShortcuts([
    {
      keys: "j",
      label: "Next part",
      group: "Reading",
      repeat: true,
      run: () => flow.step(1),
    },
    {
      keys: "k",
      label: "Previous part",
      group: "Reading",
      repeat: true,
      run: () => flow.step(-1),
    },
    {
      keys: "n",
      label: "Next question without an answer",
      group: "Questions",
      run: () => void flow.nextOpen(),
    },
    {
      keys: "w",
      label: "Next part where something was found",
      group: "Questions",
      run: () => void flow.nextFlagged(),
    },
  ]);
  useReadingKeys(() => {
    const { part, text } = flow.store.getState();
    const at = document.querySelector(`[data-part="${CSS.escape(part === "item" ? text : part)}"]`);
    return at?.closest("[data-scroll]") ?? document.querySelector("[data-layout] [data-scroll]");
  });
  useShortcuts(
    [
      {
        keys: "a",
        label: "The usual answer for all steps that are left",
        group: "Questions",
        run: () => flow.answerRest(),
      },
    ],
    !readOnly && !labeling,
  );
  useShortcuts(
    [
      {
        keys: "enter",
        label: "Write, say that a suggestion is right, or go on",
        group: "Questions",
        when: (e) => !onButton(e) && !!flow.asked,
        run: () => {
          const { key, question } = flow.asked!;
          const row = document.querySelector(`[data-ask="${CSS.escape(key)}"]`);
          const list = row?.querySelector<HTMLElement>("[aria-haspopup]");
          if (isWritten(question)) flow.edit();
          else if (list && !flow.answers.has(key)) list.click();
          else flow.agree();
        },
      },
    ],
    !readOnly && !labeling,
  );
  useShortcuts(
    [
      {
        keys: "shift+n",
        label: "Next question people disagree on",
        group: "Questions",
        run: () => void flow.nextOf(differing),
      },
    ],
    differing.size > 0,
  );
  return null;
}

/**
 * The selected label. A digit gives it its class; from then on, or after Enter, digits fill in
 * its attributes one after the other.
 */
export function LabelDetails() {
  const session = useSession();
  const classes = useClasses();
  const rows = useClassRows();
  const readOnly = useEditor((s) => s.readOnly);
  const label = useEditor((s) =>
    s.selected.size === 1 ? s.labels.get([...s.selected][0]!) : undefined,
  );
  const labeling = useLabeling();
  const [filling, setFilling] = useState<{ label: string; attribute: string } | null>(null);
  const shown = (l: Label | undefined): Attribute[] =>
    l ? shownAttributes(classes.get(l.class_id)?.attributes, l) : [];
  const attribute =
    filling?.label === label?.id
      ? shown(label).find((a) => a.id === filling?.attribute)
      : undefined;

  const details = useRef<HTMLDivElement>(null);
  const written = attribute?.type === "text" || attribute?.type === "number";
  // biome-ignore lint/correctness/useExhaustiveDependencies: every written attribute gets the caret
  useEffect(() => {
    if (written)
      details.current?.querySelector<HTMLElement>("[data-active] *:is(input, textarea)")?.focus();
  }, [written, attribute?.id]);

  /** To the first attribute after this one that has no value. */
  const next = (after?: string) => {
    const [id, more] = session.state.selected;
    const label = more ? undefined : session.state.labels.get(id ?? "");
    const all = shown(label);
    const found = all
      .slice(all.findIndex((a) => a.id === after) + 1)
      .find((a) => label?.attributes[a.id] == null);
    setFilling(label && found ? { label: label.id, attribute: found.id } : null);
  };
  const press = (key: string) => {
    if (!attribute || !label) {
      const picked = rows.find((r) => r.digit === key)?.item;
      if (picked) session.pickClass(picked.id);
      if (picked) next();
      return;
    }
    const value = valueOfKey(attribute, key);
    if (value === undefined) return;
    const many = attribute.type === "multiselect";
    const before = label.attributes[attribute.id];
    const result = many ? toggled(attribute.options, before, String(value)) : value;
    session.update(label.id, { attributes: { ...label.attributes, [attribute.id]: result } });
    if (!many) next(attribute.id);
  };

  useShortcuts(
    [
      ...DIGITS.map((keys) => ({ keys, run: () => press(keys) })),
      {
        keys: "enter",
        label: "Fill in the details of a label",
        group: "Text",
        when: (e: KeyboardEvent) => !!label && !onButton(e) && shown(label).length > 0,
        run: () => (attribute ? next(attribute.id) : next()),
      },
      { keys: "escape", when: () => !!attribute, run: () => setFilling(null) },
    ],
    labeling && !readOnly,
  );
  const chosen = useChosen();
  const owner = classes.get(chosen[0]?.class_id ?? "");
  const isAlike = chosen.every((l) => l.class_id === owner?.id);
  if (!owner || !isAlike || !shown(chosen[0]).length) return null;
  return (
    <section
      ref={details}
      aria-label={`What is asked about ${owner.name}`}
      className="border-b px-4 py-2.5"
    >
      <Attributes owner={owner} labels={chosen} active={attribute?.id} />
    </section>
  );
}

/** The words of a label, also of one in a part that is not on screen. */
export function useQuote(): (label: Label) => string {
  const { content, formatted } = useChat();
  // biome-ignore lint/correctness/useExhaustiveDependencies: formatted text has other words
  const passages = useMemo(() => new Map<string, Passage>(), [formatted]);
  return (label) => {
    if (label.kind !== "span") return "";
    const target = label.data.target ?? "";
    let passage = passages.get(target);
    if (!passage) {
      const text = textAt(content, target);
      const isResult = content.messages[Number(target.split("/")[1])]?.role === "tool";
      const isPlain = !formatted || (isResult && target.startsWith("messages/"));
      passage = isPlain ? new Passage(text) : formattedText(text);
      passages.set(target, passage);
    }
    return quoted(passage, label.data);
  };
}
