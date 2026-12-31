import { act, render } from "@testing-library/react";
import { Fragment, useState } from "react";
import { beforeAll, describe, expect, it } from "vitest";
import { keepUpWithTranslation } from "./translated";

beforeAll(keepUpWithTranslation);

const isText = (node: Node): node is Text => node instanceof Text && node.data.trim() !== "";
const loud = (words: string) => words.toUpperCase();
const withTexts = (root: Element) =>
  [root, ...root.querySelectorAll("*")].filter((e) => [...e.childNodes].some(isText));

/** The browsers, as far as a page can tell. In their language, everything is written large. */
const BROWSERS: Record<string, (root: Element) => void> = {
  /** Puts an element before each text, which goes. It translates no text twice. */
  Chrome: (root) => {
    for (const element of withTexts(root)) {
      if (element.localName === "font") continue;
      for (const text of [...element.childNodes].filter(isText)) {
        if (done.has(text)) continue;
        done.add(text);
        const font = document.createElement("font");
        font.append(new Text(loud(text.data)));
        text.before(font);
        text.remove();
      }
    }
  },
  /** Takes the texts of an element away, and puts new ones there. The last comes first. */
  Safari: (root) => {
    for (const element of withTexts(root)) {
      const nodes = [...element.childNodes];
      const texts = nodes.filter(isText).map((text) => new Text(loud(text.data)));
      for (const node of nodes) node.remove();
      element.append(...nodes.map((node) => (isText(node) ? texts.pop()! : node)));
    }
  },
  /**
   * Takes everything out, and puts it back with texts that stood next to one another as one. It
   * writes into them before they are back. jsdom does not report that, so here it comes after.
   */
  Firefox: (root) => {
    for (const element of withTexts(root)) {
      const nodes = [...element.childNodes];
      const texts = nodes.filter((node) => node instanceof Text);
      for (const node of nodes) node.remove();
      let words = "";
      const say = () => {
        const text = texts.shift()!;
        element.append(text);
        text.data = loud(words);
        words = "";
      };
      for (const node of nodes) {
        if (node instanceof Text) words += node.data;
        else {
          say();
          element.append(node);
        }
      }
      say();
    }
  },
};
const done = new WeakSet<Text>();

let change: (to: { n: number; kinds: string[] }) => void;
function Basket() {
  const [{ n, kinds }, set] = useState({ n: 4, kinds: ["pear"] });
  change = set;
  return (
    <p>
      There {n === 1 ? "is" : "are"} {n} <b>red</b> {n === 1 ? "apple" : "apples"}
      {n > 3 && " in a heavy basket"}
      {n > 3 ? <i>, careful</i> : null}
      {n < 3 && <i> only</i>}.
      {kinds.map((kind) => (
        <Fragment key={kind}>
          {" "}
          And a <u>ripe</u> {kind}.
        </Fragment>
      ))}
    </p>
  );
}

describe.each(Object.entries(BROWSERS))("%s", (_, translate) => {
  /**
   * Given a page that the browser has translated, when the app changes it, then it shows the words
   * of the app in the right order, nothing old stays, and the browser can translate it again.
   */
  it("translates a page that goes on changing", async () => {
    const { container } = render(<Basket />);
    const page = () => container.textContent;
    const plain = "There are 4 red apples in a heavy basket, careful. And a ripe pear.";
    expect(page()).toBe(plain);
    for (const [n, kinds, words] of [
      [3, ["pear"], "There are 3 red apples. And a ripe pear."],
      [1, ["plum", "pear"], "There is 1 red apple only. And a ripe plum. And a ripe pear."],
      [1, ["pear", "plum"], "There is 1 red apple only. And a ripe pear. And a ripe plum."],
      [5, [], "There are 5 red apples in a heavy basket, careful."],
      [4, ["pear"], plain],
    ] as const) {
      translate(container);
      await act(async () => {}); // the page has seen it
      expect(page()).toMatch(/^[^a-z]+$/);
      await act(async () => change({ n, kinds: [...kinds] }));
      expect(page()!.replace(/RED|RIPE|, CAREFUL| ONLY/g, (w) => w.toLowerCase())).toBe(words);
    }
  });
});

/** Given a browser that shows the original again, the texts of the app go on changing. */
it("goes back to the original", async () => {
  const Apples = ({ n }: { n: number }) => <p>{n} apples</p>;
  const { container, rerender } = render(<Apples n={4} />);
  const p = container.querySelector("p")!;
  const originals = [...p.childNodes];
  BROWSERS.Chrome!(container);
  await act(async () => {});
  p.replaceChildren(...originals);
  await act(async () => {});
  rerender(<Apples n={5} />);
  expect(p.textContent).toBe("5 apples");
  expect([...p.childNodes]).toEqual(originals);
});
