import { useState } from "react";
import cost from "./cost.json";
import { filled } from "./filled";
import { FILE } from "./links";

const SETUPS = ["one server", "small", "medium", "large"] as const;
type Setup = (typeof SETUPS)[number];
const NAMES: Record<Setup, string> = {
  "one server": "One server",
  small: "AWS, small",
  medium: "AWS, medium",
  large: "AWS, large",
};
const ABOUT: Record<Setup, string> = {
  "one server": "One Lightsail machine with 8 GB of memory runs everything",
  small: "Containers for the app and its worker, and a managed database",
  medium:
    "Two copies of the app, and a database with a standby in another zone. Adds more under load",
  large:
    "Three copies of the app, two workers and a larger database with a standby. Adds more under load",
};
const SIZES = [
  { name: "Text or a chat, 5 KB", mb: 0.005 },
  { name: "Photo, 2 MB", mb: 2 },
  { name: "Short video, 20 MB", mb: 20 },
];
const ITEMS = [1000, 3000, 10_000, 30_000, 100_000, 300_000, 1_000_000];
const PEOPLE = [
  1, 2, 3, 5, 8, 12, 20, 30, 45, 60, 90, 130, 200, 300, 400, 530, 700, 900, 1200, 1600,
];
/** How many people a size carries who label at the same time. */
const carries = (setup: Setup) =>
  setup === "one server" ? cost.one_server_people : cost.sizes[setup].people;

const dollars = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const count = (n: number) => n.toLocaleString("en-US");

function monthly(setup: Setup, gb: number) {
  const files = gb * cost.file_gb_month;
  // Every file is opened twice in a month: by the person who labels it and the one who checks it.
  const downloads = Math.max(0, gb * 2 - cost.free_downloads_gb) * cost.download_gb;
  if (setup === "one server") return { machines: cost.one_server, files, downloads };
  const { files: _, downloads: __, ...parts } = cost.sizes[setup].parts;
  const machines = Object.values(parts).reduce((sum, n) => sum + n, 0);
  return { machines, files, downloads };
}

export function Cost() {
  const [setup, setSetup] = useState<Setup>("one server");
  const [step, setStep] = useState(PEOPLE.indexOf(8));
  const [items, setItems] = useState(3);
  const [size, setSize] = useState(1);
  const people = PEOPLE[step]!;
  const choosePeople = (step: number) => {
    setStep(step);
    setSetup(SETUPS.find((s) => carries(s) >= PEOPLE[step]!) ?? "large");
  };
  const gb = (ITEMS[items]! * SIZES[size]!.mb) / 1000;
  const parts = monthly(setup, gb);
  const total = parts.machines + parts.files + parts.downloads;
  return (
    <section id="cost" className="section wide">
      <h2>What it costs to run</h2>
      <p className="lead">
        The software costs nothing, so this is the bill of your cloud. Prices of Amazon Web Services
        in {cost.region}, read on December 26, 2026, before tax.
      </p>
      <div className="grid gap-x-20 gap-y-10 lg:grid-cols-2">
        <div className="grid content-start gap-8">
          <fieldset>
            <legend>Where it runs</legend>
            <div className="choices">
              {SETUPS.map((s) => (
                <label key={s}>
                  <input
                    type="radio"
                    name="setup"
                    checked={setup === s}
                    onChange={() => setSetup(s)}
                  />
                  {NAMES[s]}
                </label>
              ))}
            </div>
            <p className="note mt-2">
              {ABOUT[setup]}. {people > carries(setup) ? "Only enough" : "Enough"} for about{" "}
              {count(carries(setup))} people at the same time.
            </p>
          </fieldset>
          <label className="slider">
            <span>
              People who label <output>{count(people)}</output>
            </span>
            <input
              type="range"
              min={0}
              max={PEOPLE.length - 1}
              value={step}
              style={filled(step, 0, PEOPLE.length - 1)}
              onChange={(e) => choosePeople(e.target.valueAsNumber)}
              aria-valuetext={count(people)}
            />
          </label>
          <label className="slider">
            <span>
              Items each month <output>{count(ITEMS[items]!)}</output>
            </span>
            <input
              type="range"
              min={0}
              max={ITEMS.length - 1}
              value={items}
              style={filled(items, 0, ITEMS.length - 1)}
              onChange={(e) => setItems(e.target.valueAsNumber)}
              aria-valuetext={count(ITEMS[items]!)}
            />
          </label>
          <fieldset>
            <legend>One item is</legend>
            <div className="choices">
              {SIZES.map((s, i) => (
                <label key={s.name}>
                  <input
                    type="radio"
                    name="size"
                    checked={size === i}
                    onChange={() => setSize(i)}
                  />
                  {s.name}
                </label>
              ))}
            </div>
          </fieldset>
        </div>
        <dl className="bill" aria-live="polite">
          <div>
            <dt>{setup === "one server" ? "The server" : "Machines, database and network"}</dt>
            <dd>{dollars(parts.machines)}</dd>
          </div>
          <div>
            <dt>{count(Math.ceil(gb))} GB of files, kept in a bucket</dt>
            <dd>{dollars(parts.files)}</dd>
          </div>
          <div>
            <dt>Downloads, each file opened twice</dt>
            <dd>{dollars(parts.downloads)}</dd>
          </div>
          <div>
            <dt>{people === 1 ? "A seat" : `Seats for ${count(people)} people`}</dt>
            <dd>$0</dd>
          </div>
          <div className="total">
            <dt>A month</dt>
            <dd>{dollars(total)}</dd>
          </div>
        </dl>
      </div>
      <div className="notes">
        <p>
          For comparison, {people === 1 ? "one user" : `${count(people)} users`} of CVAT Online on
          the monthly Team plan {people === 1 ? "is" : "are"} {dollars(Math.max(people, 2) * 33)}
          {people < 2 && ", because it starts at two"}. They host it for you, and here somebody has
          to look after the server.
        </p>
        <p>
          Files that you keep add up: every month of them costs the same again. How many people a
          size carries is estimated from{" "}
          <a href={`${FILE}/bench/README.md#load-test`}>a load test</a>: on a laptop, 500 simulated
          people worked in a project of a million images, and 99 of 100 saves took 17 ms or less. A
          model server with a graphics card for suggestions would add {dollars(cost.model_server)}.
          Smart select runs in the browser and adds nothing.{" "}
          <a href={`${FILE}/infrastructure/cost/README.md`}>How this is calculated</a>
        </p>
      </div>
    </section>
  );
}
