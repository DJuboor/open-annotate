/**
 * Keeps the app working while a browser translates it.
 *
 * The app is in English, and people who label are everywhere, so many let their browser translate
 * the page. It puts nodes of its own in the place of the texts, but React goes on with the texts
 * that it made. What it writes into them is not seen anymore, so old numbers stay. When it takes
 * one of them away, or puts something in front of it, the page ends with an error.
 *
 * So the app remembers what stands in the place of which texts. As soon as React touches one, the
 * words of the app come back to the whole sentence, and the browser translates it again.
 */

/** Texts of the app that stand next to one another, and what the browser shows there. */
interface Run {
  texts: Text[];
  shown: ChildNode[];
}

/** All runs of an element, by each text of the app in them and by each node that is shown. */
const swaps = new WeakMap<Node, Run[]>();
/** What the app wrote into texts that the browser has written over since. */
const written = new WeakMap<Node, string>();
/** What the app itself just took away or wrote into. */
const ours = new Set<Node>();

const isText = (node: Node): node is Text => node instanceof Text;

/** The texts of the app that a node on the page stands for. */
function textsOf(node: ChildNode): Text[] {
  const run = swaps.get(node)?.find(({ shown }) => shown.includes(node));
  return run ? run.texts : isText(node) ? [node] : [];
}

function remember(runs: Run[]): void {
  for (const { texts, shown } of runs)
    for (const node of [...texts, ...shown]) swaps.set(node, runs);
}

/** Shows the words of the app again. The texts are new, because browsers translate none twice. */
function renew(runs: Run[]): Map<Node, Text> {
  const fresh = new Map<Node, Text>();
  for (const { texts, shown } of runs) {
    for (const text of texts) {
      ours.add(text);
      text.data = written.get(text) ?? text.data;
      written.delete(text);
      fresh.set(text, new Text(text.data));
      shown[0]!.before(fresh.get(text)!);
    }
    for (const node of shown) {
      ours.add(node);
      node.remove();
    }
  }
  for (const [text, shown] of fresh) remember([{ texts: [text as Text], shown: [shown] }]);
  return fresh;
}

/** Returns what stands on the page for a text of the app, and for that text alone. */
function standIn(node: Node | null): Text | undefined {
  const runs = node && swaps.get(node);
  return runs?.some(({ texts }) => texts.includes(node as Text))
    ? renew(runs).get(node!)
    : undefined;
}

/** The same, to put it somewhere else or to take it away. */
function toMove(node: Node): Text | undefined {
  const shown = standIn(node);
  if (shown) ours.add(shown);
  return shown;
}

/** Finds out what was put in the place of the texts of an element. */
function compare(parent: Node, changes: MutationRecord[]): void {
  const now = [...parent.childNodes];
  const was = [...now];
  for (const { addedNodes, removedNodes, previousSibling } of changes.reverse()) {
    const at = previousSibling ? was.indexOf(previousSibling as ChildNode) + 1 : 0;
    was.splice(at, addedNodes.length, ...([...removedNodes] as ChildNode[]));
  }
  // The elements of the app divide its texts, unless the translation has them in another order.
  const stays = (node: ChildNode) =>
    !isText(node) && !swaps.has(node) && was.includes(node) && now.includes(node);
  const elements = now.filter(stays);
  const inOrder = was.filter(stays).every((node, i) => node === elements[i]);
  const divide = (nodes: ChildNode[]) => {
    const parts: ChildNode[][] = [[]];
    for (const node of nodes) {
      if (!stays(node)) parts.at(-1)!.push(node);
      else if (inOrder) parts.push([]);
    }
    return parts;
  };
  const places = divide(now);
  const runs = divide(was).map((part, i) => {
    const texts = [...new Set(part.flatMap(textsOf))];
    const shown = places[i]!;
    if (texts.length && !shown.length) {
      // All its words stand somewhere else now. An empty text keeps the place.
      shown.push(new Text());
      parent.insertBefore(shown[0]!, (inOrder && elements[i]) || null);
    }
    return { texts, shown };
  });
  const isSame = ({ texts, shown }: Run) =>
    texts.length === shown.length && texts.every((text, i) => text === shown[i]);
  if (!runs.every(isSame)) remember(runs);
  // The browser shows the original again.
  else for (const { texts } of runs) for (const text of texts) swaps.delete(text);
}

function notice(records: MutationRecord[]): void {
  const parents = new Map<Node, MutationRecord[]>();
  for (const record of records) {
    const { type, target, oldValue } = record;
    if (type === "childList") {
      const changes = parents.get(target);
      if (changes) changes.push(record);
      else parents.set(target, [record]);
    } else if (!ours.has(target) && !written.has(target)) written.set(target, oldValue!);
  }
  const isSwapped = (node: Node) => !ours.has(node) && (isText(node) || swaps.has(node));
  for (const [parent, changes] of parents)
    if (changes.some(({ removedNodes }) => [...removedNodes].some(isSwapped)))
      compare(parent, changes);
  ours.clear();
}

/** Starts to watch what a browser does to the texts of the app. Comes before React does anything. */
export function keepUpWithTranslation(): void {
  const { insertBefore, appendChild, removeChild } = Element.prototype;
  Element.prototype.insertBefore = function <T extends Node>(node: T, before: Node | null): T {
    const moved = toMove(node) ?? node;
    const next = standIn(before) ?? before;
    // Extensions of the browser move things too. Then the end is a better place than an error.
    insertBefore.call(this, moved, next?.parentNode === this ? next : null);
    return node;
  };
  Element.prototype.appendChild = function <T extends Node>(node: T): T {
    appendChild.call(this, toMove(node) ?? node);
    return node;
  };
  Element.prototype.removeChild = function <T extends Node>(node: T): T {
    const shown = toMove(node) ?? node;
    swaps.delete(node);
    ours.add(node);
    if (shown.parentNode === this) removeChild.call(this, shown);
    return node;
  };
  const words = Object.getOwnPropertyDescriptor(Node.prototype, "nodeValue")!;
  Object.defineProperty(Text.prototype, "nodeValue", {
    ...words,
    set(this: Text, value: string | null) {
      ours.add(this);
      written.delete(this);
      words.set!.call(this, value);
      standIn(this);
    },
  });
  const watcher = new MutationObserver((records) => {
    notice(records);
    watcher.takeRecords(); // what this changed itself
  });
  watcher.observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
    characterDataOldValue: true,
  });
}
