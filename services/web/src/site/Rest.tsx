/**
 * "Find the rest" on a drone picture, as it was recorded in the app on December 28, 2026: what the
 * model in the browser found after a click on one car, the surest first. The outlines are pixels of
 * the corner that was on the screen, which is 2160 x 1260 of the 40868 x 42719 of the whole.
 */
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { filled } from "./filled";
import small from "./rest/accra-1240.webp";
import large from "./rest/accra-2160.webp";
import cars from "./rest/cars.json";
import city from "./rest/city.webp";

const ALL = cars.found.length;
const EACH = 45; // ms between one and the next, when they appear

export function Rest() {
  const [count, setCount] = useState(cars.sure);
  const [gone, setGone] = useState<ReadonlySet<number>>(new Set());
  const [isKept, setKept] = useState(false);
  const picture = useRef<HTMLDivElement>(null);
  const appearing = useRef(0);
  const shown = cars.found.slice(0, count).flatMap((d, n) => (gone.has(n) ? [] : [{ d, n }]));

  // They appear one after the other once somebody gets here.
  useEffect(() => {
    const place = picture.current!;
    // On a phone only half of the picture fits: start with the car that was clicked.
    if (place.scrollWidth > place.clientWidth) {
      place.scrollLeft = place.scrollWidth * (888 / 2160) - place.clientWidth / 2;
      place.tabIndex = 0; // the arrow keys move it, as a finger does
    }
    const isStill = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (isStill || place.getBoundingClientRect().top < innerHeight) return;
    setCount(0);
    const watch = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        watch.disconnect();
        appearing.current = window.setInterval(() => {
          setCount((n) => Math.min(n + 1, cars.sure));
        }, EACH);
        window.setTimeout(() => clearInterval(appearing.current), EACH * (cars.sure + 2));
      },
      { threshold: 0.6 },
    );
    watch.observe(place);
    return () => {
      watch.disconnect();
      clearInterval(appearing.current);
    };
  }, []);

  const remove = ({ target }: MouseEvent) => {
    const n = (target as SVGElement).dataset.n;
    if (n && !isKept) setGone(new Set(gone).add(Number(n)));
  };

  return (
    <section id="rest" className="section wide">
      <h2>Mark one car, find the rest</h2>
      <p className="lead">
        Somebody clicked the red car and pressed one key, and a model outlined {cars.sure} more
        things like it. It runs in the browser: no server with a graphics card, and the picture
        stays in your network.
      </p>
      <div className="lot">
        <div ref={picture} className="ground">
          <img
            src={small}
            srcSet={`${small} 1240w, ${large} 2160w`}
            sizes="(max-width: 760px) 200vw, min(92rem, 92vw)"
            width="2160"
            height="1260"
            loading="lazy"
            alt="A parking lot beside a round hall in Accra, from above"
          />
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: the slider does the same for the keyboard */}
          <svg
            viewBox="0 0 2160 1260"
            role="img"
            aria-label={`Outlines around the car that was clicked and ${shown.length} other things`}
            data-kept={isKept || undefined}
            onClick={remove}
          >
            {shown.map(({ d, n }) => (
              <path key={n} d={d} data-n={n} />
            ))}
            <path d={cars.clicked} className="clicked" />
            <circle cx="888" cy="910" r="9" />
          </svg>
        </div>
        <div className="city" aria-hidden="true">
          <div>
            <img src={city} width="360" height="376" loading="lazy" alt="" />
            <i />
          </div>
          1.75 gigapixels
        </div>
        <div className="keep">
          <p aria-live="polite">
            <i />
            <b>Car</b>{" "}
            <span>{isKept ? `${shown.length + 1} labeled` : `${shown.length} more`}</span>
          </p>
          <label className="slider">
            Fewer
            <input
              type="range"
              min={0}
              max={ALL}
              value={count}
              style={filled(count, 0, ALL)}
              aria-label="How much of what was found to show"
              onChange={(e) => {
                clearInterval(appearing.current);
                setKept(false);
                setGone(new Set());
                setCount(e.target.valueAsNumber);
              }}
            />
            More
          </label>
          <button type="button" className="button main" onClick={() => setKept(!isKept)}>
            {isKept ? "Undo" : `Keep ${shown.length}`}
          </button>
        </div>
      </div>
      <div className="notes">
        <p>
          Of these {cars.sure} outlines, 25 hold one car each. The others are the cabs of two
          trucks, a motorcycle, the back of a pickup, and two cars in one outline. Four cars are
          missing, and the slider brings two of them back. Click what is wrong and it is gone.
        </p>
        <p>
          The picture is one corner of a drone's view of Accra with 1.75 billion pixels. In the
          editor it moves like a map, and labels are measured in meters. Nobody has to cut it up
          first, and slides from a microscope work the same way.
        </p>
        <p>
          This was recorded on a laptop. The first outlines came after 4 seconds, and all {ALL}{" "}
          after 13. On 190 public pictures it found 59% of what one example stood for, and 53% of
          what it showed was right. Picture:{" "}
          <a href="https://source.coop/open-cities/ai-challenge">GFDRR Labs, Open Cities</a>, CC BY
          4.0.
        </p>
      </div>
    </section>
  );
}
