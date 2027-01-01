import { Compare } from "./Compare";
import { Cost } from "./Cost";
import { FirstLabels } from "./FirstLabels";
import { FirstPass } from "./FirstPass";
import { Install } from "./Install";
import type { Kind } from "./kinds";
import { DEMO, FILE, REPO } from "./links";
import { Phones } from "./Phones";
import { Rest } from "./Rest";
import { RoundTrips } from "./RoundTrips";
import { Hero } from "./sky/Hero";
import { Train } from "./Train";
import { Try } from "./Try";

/** The logo of the product: an open box, and a point in the corner that somebody has to look at. */
const Logo = () => (
  <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className="size-7">
    <path
      d="M13 4H7.5A3.5 3.5 0 0 0 4 7.5v9A3.5 3.5 0 0 0 7.5 20h9a3.5 3.5 0 0 0 3.5-3.5V11"
      stroke="currentColor"
      strokeWidth="2.6"
      strokeLinecap="round"
    />
    <circle cx="19" cy="5" r="3" fill="var(--need)" />
  </svg>
);

export function Page({ kinds }: { kinds: Kind[] }) {
  return (
    <>
      <main id="top">
        <Hero>
          <header className="top wide">
            <a href="#top" className="name">
              <Logo />
              OpenAnnotate
            </a>
            <nav aria-label="This page">
              <a href="#try">Try it</a>
              <a href="#compare">Compare</a>
              <a href="#cost">Cost</a>
              <a href="#install">Install</a>
              <a href={`${FILE}/docs/README.md`}>Docs</a>
              <a href={REPO}>GitHub</a>
            </nav>
          </header>
          <div className="message wide">
            <h1>Data labeling that shows where people disagree</h1>
            <p>
              Open source, for images, video, medical scans, time series, text, chats, audio,
              documents and point clouds. Every feature is free, and it runs on your own machines.
            </p>
            <div className="actions">
              <a href={DEMO} className="button main">
                Open the demo
              </a>
              <a href="#install" className="button">
                Run it yourself
              </a>
            </div>
          </div>
        </Hero>
        <Try kinds={kinds} />
        <Rest />
        <FirstLabels />
        <Phones />
        <RoundTrips />
        <Train />
        <FirstPass />
        <Compare />
        <Cost />
        <Install />
      </main>
      <footer data-theme="dark">
        <div className="wide">
          <p>
            OpenAnnotate is open source under the Apache 2.0 license.{" "}
            <a href="licenses.txt">What this page is made of</a>
          </p>
          <p>
            This page sets no cookies. Cloudflare, which hosts it, counts visits without recognizing
            anybody. The galaxies and the votes about them are from Galaxy Zoo DECaLS, most photos
            and videos from Wikimedia Commons, papers and recordings from people who published them
            under open licenses. Most texts, the invoices and the street in 3D are made up for this
            page and the example projects. <a href="samples/sources.txt">All sources</a>
          </p>
        </div>
      </footer>
    </>
  );
}
