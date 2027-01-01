/** A formula as it is printed. With its fonts it is large, so it loads with the first formula. */
import katex from "katex";
import "katex/dist/katex.min.css";
import { memo, useLayoutEffect } from "react";
import type { Formula as Found } from "./formulas";

export default memo(function Formula({
  source,
  tex,
  display,
  onDrawn,
}: Omit<Found, "at"> & { onDrawn?: () => void }) {
  const html = printed(tex, display);
  useLayoutEffect(() => onDrawn?.(), [onDrawn]);
  // What cannot be read as a formula stays as it was written, as it may never have been one.
  if (html === null) return source;
  // biome-ignore lint/security/noDangerouslySetInnerHtml: made by KaTeX, which escapes the text
  return <span dangerouslySetInnerHTML={{ __html: html }} />;
});

function printed(tex: string, displayMode: boolean): string | null {
  try {
    // Without trust, a formula cannot make links, pictures or classes.
    return katex.renderToString(tex, { displayMode, trust: false, strict: "ignore", maxSize: 20 });
  } catch {
    return null;
  }
}
