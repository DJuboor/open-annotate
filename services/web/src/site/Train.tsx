/**
 * What four detectors find on a page that none of them has seen, as they said it on December 28,
 * 2026. The first is the general one of the model server, asked for the names of the classes. The
 * others learned from pages of DocLayNet. The scores are from 300 pages of other documents.
 */
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { FILE } from "./links";
import steps from "./train/found.json";
import small from "./train/page-720.webp";
import large from "./train/page-1440.webp";

const LAST = steps.length - 1;
const EACH = 1500; // ms that each one is shown, until somebody chooses
const COLORS: Record<string, string> = {
  Text: "#0072b2",
  "Section header": "#d55e00",
  Table: "#e69f00",
  Caption: "#009e73",
  "Page header": "#6a51a3",
  "List item": "#56b4e9",
  Title: "#cc79a7",
};
const SEEN = [
  "The general model finds things by name. Here it takes the page for an item of a list, and the table for text.",
  "Paragraphs and headings are there. It misses the table.",
  "Now it sees the table too.",
  "It is surer of the table, and still takes the caption above it for text.",
];

export function Train() {
  const [at, setAt] = useState(LAST);
  const page = useRef<HTMLDivElement>(null);
  const showing = useRef(0);

  // Once somebody gets here, it goes from the first to the last.
  useEffect(() => {
    const isStill = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (isStill || page.current!.getBoundingClientRect().top < innerHeight) return;
    setAt(0);
    const watch = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        watch.disconnect();
        showing.current = window.setInterval(() => setAt((n) => Math.min(n + 1, LAST)), EACH);
        window.setTimeout(() => clearInterval(showing.current), EACH * steps.length);
      },
      { threshold: 0.5 },
    );
    watch.observe(page.current!);
    return () => {
      watch.disconnect();
      clearInterval(showing.current);
    };
  }, []);

  return (
    <section id="train" className="section wide train">
      <div>
        <h2>Your labels become a model</h2>
        <p className="lead">
          One click trains a detector on what your team has labeled, on your own graphics card. It
          labels the next pictures for you.
        </p>
      </div>
      <figure>
        <div ref={page} className="page">
          <img
            src={small}
            srcSet={`${small} 720w, ${large} 1440w`}
            sizes="(max-width: 1023px) 92vw, 42rem"
            width="1440"
            height="1864"
            loading="lazy"
            alt="A page with two columns of text, headings and a table"
          />
          <ul aria-hidden="true">
            {steps[at]!.found.map(({ id, is, box: [left, top, right, bottom], named }) => (
              <li
                key={id}
                data-name={bottom! - top! < 3 ? "beside" : top! < 2 ? "inside" : undefined}
                style={
                  {
                    "--class": COLORS[is],
                    inset: `${top}% ${100 - right!}% ${100 - bottom!}% ${left}%`,
                  } as CSSProperties
                }
              >
                {named && <span>{is}</span>}
              </li>
            ))}
          </ul>
        </div>
        <figcaption className="note">
          A page of a <a href="https://doi.org/10.3133/fs20153081">fact sheet about Landsat</a>,
          U.S. Geological Survey, public domain
        </figcaption>
      </figure>
      <div>
        <fieldset>
          <legend>Trained on</legend>
          {steps.map(({ pages, ap50 }, n) => (
            <label key={pages}>
              <input
                type="radio"
                name="pages"
                checked={at === n}
                onChange={() => {
                  clearInterval(showing.current);
                  setAt(n);
                }}
              />
              {pages ? `${pages.toLocaleString("en-US")} pages` : "Nothing yet"}
              <i style={{ "--score": ap50 } as CSSProperties} />
              <b>{Math.round(ap50 * 100)}%</b>
            </label>
          ))}
        </fieldset>
        <p className="seen" aria-live="polite">
          {SEEN[at]}
        </p>
        <p className="note">
          The numbers are mAP50 on 300 pages of other documents. The trainings took 7, 9 and 18
          minutes on a laptop. You can take the model with you: a ZIP with an ONNX file and a short
          program that runs it. <a href={`${FILE}/docs/models.md`}>How training works</a>
        </p>
      </div>
    </section>
  );
}
