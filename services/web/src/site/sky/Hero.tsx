/**
 * The first screen: real pictures with the real votes of volunteers. They start as a sheet of
 * pictures in rows, go next to those that look like them, and those that people differed about
 * turn pink. Visitors can settle a few.
 */
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type { Rect } from "@/map/camera";
import { type Galaxies, getGalaxies, getPicture } from "./galaxies";
import { Ring, Settle, titleOf, Votes } from "./Settle";
import { Sky } from "./sky";

/** What lies where on the map. */
const PLACES = [
  { text: "Seen from the side", x: 0.31, y: 0.33 },
  { text: "Spirals", x: 0.85, y: 0.42 },
  { text: "Not galaxies", x: 0.93, y: 0.72 },
];
/** Half of the width of the longest of them, and some. */
const ROOM_FOR_NAME = 78;
const ROOM_FOR_MARK = 24;
/** Below this width the text is under the sky and not on it, as in site.css. */
const PHONE = 760;
const MANY = new Intl.NumberFormat("en-US");

interface Hovered {
  n: number;
  x: number;
  y: number;
  side: number;
}

export function Hero({ children }: { children: ReactNode }) {
  const section = useRef<HTMLElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const places = useRef<HTMLDivElement>(null);
  const marks = useRef<HTMLDivElement>(null);
  const [galaxies, setGalaxies] = useState<Galaxies>();
  const [sky, setSky] = useState<Sky>();
  const [isSorted, setSorted] = useState(false);
  const [hovered, setHovered] = useState<Hovered | null>(null);
  const [settled] = useState(() => new Set<number>());
  const [left, setLeft] = useState(0);
  const [open, setOpen] = useState<number | null>(null);
  const [done, setDone] = useState<ReadonlySet<number>>(new Set());

  useEffect(() => {
    let made: Sky | undefined;
    let isGone = false;
    Promise.all([getGalaxies(), getPicture("galaxies/sheet.webp")])
      .then(([found, sheet]) => {
        if (isGone) return;
        const message = section.current!.querySelector<HTMLElement>(".message")!;
        const width = () => section.current!.clientWidth;
        let below = 0;
        made = new Sky(host.current!, canvas.current!, found, sheet, settled, {
          textBelow: () => {
            if (width() >= PHONE) return null;
            below = message.offsetTop || below; // it is not there while somebody settles a spot
            return below;
          },
          onSorted: () => setSorted(true),
          onHover: (n, at) => setHovered(n === null ? null : { n, ...at }),
          onFrame: (placeOf, zoom) => {
            const put = (element: Element | undefined, x: number, y: number, room = 0) => {
              if (!element) return;
              const [left, top] = placeOf(x, y);
              const inside = Math.max(room, Math.min(width() - room, left));
              (element as HTMLElement).style.transform = `translate(${inside}px, ${top}px)`;
            };
            PLACES.forEach(({ x, y }, i) => {
              put(places.current?.children[i], x, y, ROOM_FOR_NAME);
            });
            found.spots.forEach(({ x, y }, i) => {
              put(marks.current?.children[i], x, y, ROOM_FOR_MARK);
            });
            places.current?.style.setProperty("opacity", zoom > 1.5 ? "0" : "1");
          },
        });
        setGalaxies(found);
        setLeft([...Array(found.count).keys()].filter(found.isDisputed).length);
        setSky(made);
      })
      // The sheet of pictures stays where it is.
      .catch((error) => console.warn(error));
    return () => {
      isGone = true;
      made?.destroy();
    };
  }, [settled]);

  const spot = open === null ? undefined : galaxies?.spots[open];
  const choose = (i: number) => {
    setOpen(i);
    // On a phone, the sky and the panel fill the window together.
    if (section.current!.clientWidth < PHONE) section.current!.scrollIntoView();
  };
  // The panel is there after this render, and the camera keeps clear of it.
  useEffect(() => {
    if (!sky) return;
    const around = host.current!.getBoundingClientRect();
    const panels = spot ? section.current!.querySelectorAll("[data-panel]") : [];
    const avoid = [...panels].map((panel): Rect => {
      const { x, y, width, height } = panel.getBoundingClientRect();
      return { x: x - around.x, y: y - around.y, width, height };
    });
    sky.show(spot?.members ?? null, avoid);
  }, [sky, spot]);

  const look = useCallback((n: number | null) => sky?.look(n), [sky]);
  const settle = (some: number[]) => {
    for (const n of some) settled.add(n);
    setLeft(left - some.length);
    sky?.change();
    const isAll = spot?.members.every((n) => settled.has(n));
    if (isAll) setDone(new Set(done).add(open!));
  };
  const next = galaxies?.spots.findIndex((_, i) => i !== open && !done.has(i)) ?? -1;
  const isOpen = open !== null;

  return (
    <section ref={section} data-theme="dark" className="hero" data-open={isOpen || undefined}>
      {children}
      <div
        ref={host}
        className="sky"
        role="img"
        aria-label="Pictures of galaxies, sorted by what they look like. Pink ones are those that people disagree about."
        style={{ backgroundImage: "url(galaxies/sheet.webp)" }}
      >
        <canvas ref={canvas} data-ready={sky ? "" : undefined} />
      </div>
      <div ref={places} aria-hidden="true" className="places" data-shown={isSorted || undefined}>
        {PLACES.map(({ text }) => (
          <span key={text}>
            <b>{text}</b>
          </span>
        ))}
      </div>
      <div className="shade" aria-hidden="true" />
      <div ref={marks} className="marks">
        {isSorted &&
          galaxies?.spots.map((one, i) => (
            <button
              key={titleOf(one)}
              type="button"
              aria-label={`Spot ${i + 1}: ${titleOf(one)} ${one.members.length} galaxies`}
              title={titleOf(one)}
              onClick={() => choose(i)}
            >
              <span className="block animate-pop" style={{ animationDelay: `${i * 70}ms` }}>
                <Ring
                  number={i + 1}
                  state={done.has(i) ? "done" : i === open ? "current" : "open"}
                />
              </span>
            </button>
          ))}
      </div>
      {galaxies && isSorted && !isOpen && (
        <aside data-panel className="about animate-fade">
          <p>
            <b className="num">{MANY.format(galaxies.count)}</b> galaxies, sorted by what they look
            like. The volunteers of Galaxy Zoo could not agree about the{" "}
            <b className="num text-need-ink">{MANY.format(left)} pink ones</b>.
          </p>
          {next >= 0 && (
            <button type="button" className="button need" onClick={() => choose(next)}>
              Settle a few
            </button>
          )}
        </aside>
      )}
      {hovered && galaxies && (
        <div
          aria-hidden="true"
          className="glance"
          style={{ left: hovered.x, top: hovered.y + hovered.side / 2 }}
        >
          <Votes votes={galaxies.votesOn(hovered.n)} />
        </div>
      )}
      {galaxies && spot && (
        <Settle
          key={open}
          galaxies={galaxies}
          spot={spot}
          number={open! + 1}
          left={left}
          next={galaxies.spots[next]}
          onLook={look}
          onSettle={settle}
          onNext={() => choose(next)}
          onClose={() => setOpen(null)}
        />
      )}
    </section>
  );
}
