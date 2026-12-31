/**
 * Acts like the page translation of Chrome, as far as a page can tell: a moment after a text
 * appears, a <font> element stands in its place, and no text is translated twice. The words stay
 * the same, so that tests find them.
 */
export function translator(): void {
  const LEFT_ALONE = "script, style, textarea, code, kbd, font, svg, [translate=no]";
  const done = new WeakSet<Text>();
  const translate = (root: Node) => {
    const texts: Text[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    if (root instanceof Text) texts.push(root);
    while (walker.nextNode()) texts.push(walker.currentNode as Text);
    for (const text of texts) {
      if (done.has(text) || !/\p{L}|\d/u.test(text.data)) continue;
      if (!text.parentElement || text.parentElement.closest(LEFT_ALONE)) continue;
      done.add(text);
      const [outer, inner] = [document.createElement("font"), document.createElement("font")];
      outer.style.verticalAlign = inner.style.verticalAlign = "inherit";
      inner.textContent = text.data;
      outer.append(inner);
      text.before(outer);
      text.remove();
    }
  };
  let waiting = new Set<Node>();
  const later = (node: Node) => {
    if (!waiting.size)
      setTimeout(() => {
        const now = waiting;
        waiting = new Set();
        for (const root of now) if (root.isConnected) translate(root);
      }, 40);
    waiting.add(node);
  };
  new MutationObserver((changes) => {
    for (const { type, target, addedNodes } of changes)
      for (const node of type === "characterData" ? [target] : addedNodes) later(node);
  }).observe(document, { childList: true, characterData: true, subtree: true });
}
