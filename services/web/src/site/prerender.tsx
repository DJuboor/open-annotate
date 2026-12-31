import { renderToString } from "react-dom/server";
import { KINDS, type Kind } from "./kinds";
import { Page } from "./Page";

/** The kinds of work that there is a sample for, and the page as HTML. */
export function prerender(samples: string[]) {
  const kinds: Kind[] = KINDS.filter((k) => samples.includes(`${k.sample}.json`));
  return { kinds, html: renderToString(<Page kinds={kinds} />) };
}
