/** Finding the formulas in a text before Markdown reads it, where _ and \ mean something else. */

export interface Formula {
  /** All of it as it was written. */
  source: string;
  /** What stands between the marks, in LaTeX. */
  tex: string;
  /** On a line of its own. */
  display: boolean;
  /** Where it starts in the text. */
  at: number;
}

const CODE = String.raw`(?:^ {0,3}(${"`"}{3,}|~{3,})[\s\S]*?(?:^ {0,3}\1[${"`"}~]*[ \t]*$|(?![\s\S])))|(${"`"}+)(?!${"`"})[\s\S]*?[^${"`"}]\2(?!${"`"})`;
const DISPLAY = String.raw`\$\$([\s\S]+?)\$\$|(?<!\\)\\\[([\s\S]+?)\\\]|(\\begin\{((?:align|equation|gather|multline|array|cases|[pbvBV]?matrix)(?:ed|at)?\*?)\}[\s\S]+?\\end\{\6\})`;
const INLINE = String.raw`(?<!\\)\\\(([\s\S]+?)\\\)|(?<![\\$A-Z0-9])\$(?![\s$])((?:\\[\s\S]|[^$\\\n]|\n(?![ \t]*\n))*?)(?<![\s\\])\$(?![A-Z0-9_{])`;
/** With a space at both ends, as some small models write: $ x $. Not between "5 $ and 10 $". */
const SPACED = String.raw`(?<![\\$\w])(?<!\d )\$ +((?:\\[\s\S]|[^$\\\n])+?) +\$(?!\w)`;
const FORMULAS = new RegExp(`${CODE}|${DISPLAY}|${INLINE}|${SPACED}`, "gm");

/** "$5 a month or US$" is no formula: it starts with a sum of money and goes on in words. */
const isMoney = (tex: string): boolean =>
  /^\d/.test(tex) && /[a-z]{3}/i.test(tex.replace(/\\[a-z]+(\{[^{}]*\})?/gi, ""));

const MARK = "\uE000"; // a character for private use, which no text contains
const standIn = (n: number): string => `\`${MARK}${n}\``;

/** Puts a piece of code in the place of each formula: Markdown leaves that alone. */
export function takeFormulas(text: string): { text: string; formulas: Formula[] } {
  const formulas: Formula[] = [];
  if (!/[$\\]/.test(text)) return { text, formulas };
  const without = text.replace(
    FORMULAS,
    (found, fence, ticks, dollars, brackets, environment, _name, round, close, spaced, at) => {
      const dollar = close ?? spaced;
      if (fence || ticks || (dollar !== undefined && isMoney(dollar))) return found;
      const display = dollars ?? brackets ?? environment;
      const tex = (display ?? round ?? dollar).trim();
      formulas.push({ source: found, tex, display: display !== undefined, at });
      return standIn(formulas.length - 1);
    },
  );
  return { text: without, formulas };
}

/** The formula that a piece of code stands for, if it does. */
export const formulaIn = (code: unknown, formulas: Formula[]): Formula | undefined =>
  typeof code === "string" && code.startsWith(MARK) ? formulas[Number(code.slice(1))] : undefined;

/** Turns places in the text without formulas into places in the text that they were taken from. */
export function placesWith(formulas: Formula[]): (at: number) => number {
  let longer = 0;
  const shifts = formulas.map(({ at, source }, n) => {
    const end = at - longer + standIn(n).length;
    longer += source.length - standIn(n).length;
    return [end, longer] as const;
  });
  return (at) => at + (shifts.findLast(([end]) => end <= at)?.[1] ?? 0);
}
