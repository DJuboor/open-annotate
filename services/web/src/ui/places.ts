/** Where the words of formatted text stand in the Markdown that it was made from. */
import type { Element, ElementContent, Root, RootContent } from "hast";
import { type Formula, formulaIn, placesWith } from "./formulas";

/** A piece of text on the page, and the part of the source that it stands for. */
export interface Place {
  /** Where it starts in the text of the page, which has a line break between two blocks. */
  at: number;
  text: string;
  /** In the source: as long as the text, except where & is written as &amp;. */
  from: number;
  to: number;
  /** It is printed as a formula, and its text is how that is written. */
  isFormula: boolean;
}

type Found = Pick<Place, "text" | "from" | "to">;

const ENTITY = /&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z][a-z\d]{1,31});/gi;
const SPACE = /\s/g;
const APART = 200; // characters that can lie between two that follow each other on the page

/**
 * Finds a piece of text in its source. In between there can be escapes, and what starts a line of a
 * list or a quote. Characters that are not in the source come without a place.
 */
function align(text: string, source: string): (Found | string)[] {
  const found: (Found | string)[] = [];
  let at = 0;
  let index = 0;
  const after = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at;
    return pattern.exec(source);
  };
  for (const letter of text) {
    // A line break in a piece of code becomes a space.
    const next = letter.trim() ? source.indexOf(letter, at) : (after(SPACE)?.index ?? -1);
    const entity = after(ENTITY);
    const isEntity =
      !!entity && (next < 0 || entity.index <= next) && !text.startsWith(entity[0], index);
    const from = isEntity ? entity.index : next;
    index += letter.length;
    if (from < 0 || from - at > APART) {
      found.push(letter);
      continue;
    }
    at = from + (isEntity ? entity[0] : letter).length;
    const last = found.at(-1);
    const goesOn =
      !isEntity &&
      typeof last === "object" &&
      last.to === from &&
      last.to - last.from === last.text.length;
    if (goesOn) {
      last.to = at;
      last.text += letter;
    } else found.push({ text: letter, from, to: at });
  }
  return found;
}

type Written = { value: string; position?: Element["position"] };
type Range = readonly [start: number, end: number];
const rangeOf = ({ position }: Pick<Written, "position">): Range | undefined =>
  position && [position.start.offset ?? 0, position.end.offset ?? 0];

/** What stands in a line of text. Everything else begins a new block, or is no text. */
const INLINE = new Set(["a", "code", "del", "em", "strong", "sub", "sup"]);

/**
 * A step between reading Markdown and drawing it.
 *
 * @param source What Markdown has read, which has stand-ins for the formulas.
 * @param places Gets every piece of text, which then becomes an element with its place on the page:
 *   data-at, and data-until when it is a formula.
 */
export function placing(source: string, formulas: Formula[], places?: Place[]) {
  const inText = placesWith(formulas);
  const formulaOf = (node?: RootContent): Formula | undefined => {
    const inner = node?.type === "element" && node.tagName === "code" && node.children[0];
    return inner && inner.type === "text" ? formulaIn(inner.value, formulas) : undefined;
  };
  return () => (tree: Root) => {
    let last = 0; // where the text before this one ended in the source
    let end = 0; // and on the page
    let isNew = false; // a block began since then

    const piece = (found: Found, child: ElementContent, isFormula = false): Element => {
      const at = end + (isNew && end ? 1 : 0);
      end = at + found.text.length;
      isNew = false;
      places?.push({ ...found, at, isFormula });
      const properties = { dataAt: at, ...(isFormula && { dataUntil: end }) };
      return { type: "element", tagName: "span", properties, children: [child] };
    };

    /** The pieces of a text. What Markdown adds by itself, such as line breaks, stays as it is. */
    const textIn = (node: Written, parent: Root | Element, around: Range): ElementContent[] => {
      const all: ElementContent[] = [{ type: "text", value: node.value }];
      const isCode = "tagName" in parent && parent.tagName === "code";
      const own = rangeOf(node);
      if (!own && !isCode && !node.value.trim()) return all;
      let [start, stop] = own ?? [Math.max(last, around[0]), around[1]];
      if (isCode) {
        const marks = /^(`+|~{3,}[^\n]*\n?)/.exec(source.slice(start, stop))?.[0];
        // The first line of a block of code only names its language.
        const isBlock = !own && marks && marks.length > 2;
        start = isBlock ? source.indexOf("\n", start) + 1 : start + (marks?.length ?? 0);
      }
      const within = source.slice(start, Math.max(start, stop));
      const whole = within.indexOf(node.value);
      if (whole < 0 && !own && !rangeOf(parent)) return all;
      const found =
        whole < 0
          ? align(node.value, within)
          : [{ text: node.value, from: whole, to: whole + node.value.length }];
      return found.map((one) => {
        if (typeof one === "string") return { type: "text", value: one };
        last = start + one.to;
        const place = { ...one, from: inText(start + one.from), to: inText(last) };
        return piece(place, { type: "text", value: one.text });
      });
    };

    const walk = (parent: Root | Element, around: Range): void => {
      const children = (parent.children as RootContent[]).flatMap((node, i, all) => {
        const formula = formulaOf(node);
        if (formula) {
          last = rangeOf(node)?.[1] ?? last;
          if (!places) return node;
          const { at: from, source: text, display } = formula;
          isNew ||= display;
          const one = piece({ text, from, to: from + text.length }, node as Element, true);
          isNew = display;
          return one;
        }
        if (node.type === "element") {
          const isBlock = !INLINE.has(node.tagName);
          isNew ||= isBlock;
          walk(node, rangeOf(node) ?? around);
          isNew ||= isBlock;
          return node;
        }
        if (!("value" in node) || node.type === "comment") return node;
        // The line break after a formula with a line of its own would be an empty line.
        const before = all.slice(0, i).findLast((n) => !("tagName" in n && n.tagName === "br"));
        if ("tagName" in parent && parent.tagName === "p" && formulaOf(before)?.display)
          node.value = node.value.trimStart();
        return places && node.value ? textIn(node, parent, around) : node;
      });
      parent.children = children as Element["children"];
    };
    walk(tree, [0, source.length]);
  };
}
