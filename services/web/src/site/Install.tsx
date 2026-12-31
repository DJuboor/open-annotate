import { useEffect, useState } from "react";
import { FILE, REPO } from "./links";

/** The file of the newest release, which fits its images. The one in main may be ahead of them. */
const COMPOSE = `${REPO}/releases/latest/download/compose.yaml`;
const SYSTEMS = ["Mac or Linux", "Windows"] as const;
/** curl is something else in the PowerShell of Windows, and it does not know &&. */
const COMMANDS: Record<(typeof SYSTEMS)[number], [get: string, start: string]> = {
  "Mac or Linux": [`curl -LO ${COMPOSE} && `, "docker compose up --detach --wait"],
  Windows: [`curl.exe -LO ${COMPOSE}; `, "docker compose up --detach --wait"],
};

export function CopyButton({ text, label = "Copy" }: { text: () => string; label?: string }) {
  const [said, setSaid] = useState("");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text());
      setSaid("Copied");
    } catch {
      setSaid("Select it to copy"); // only pages with HTTPS may write to the clipboard
    }
    setTimeout(() => setSaid(""), 2000);
  };
  return (
    <button type="button" className="button" onClick={copy}>
      <span role="status">{said || label}</span>
    </button>
  );
}

export function Install() {
  const [system, setSystem] = useState<(typeof SYSTEMS)[number]>("Mac or Linux");
  useEffect(() => {
    if (/win/i.test(navigator.platform)) setSystem("Windows");
  }, []);
  const command = COMMANDS[system];
  return (
    <section id="install" data-theme="dark" className="closing">
      <div className="section wide">
        <h2>Run it on your own machine</h2>
        <fieldset className="choices">
          <legend className="sr-only">Your computer</legend>
          {SYSTEMS.map((name) => (
            <label key={name}>
              <input
                type="radio"
                name="system"
                checked={system === name}
                onChange={() => setSystem(name)}
              />
              {name}
            </label>
          ))}
        </fieldset>
        <div className="command">
          <code>
            {command.map((line) => (
              <span key={line}>{line}</span>
            ))}
          </code>
          <CopyButton text={() => command.join("")} />
        </div>
        <ol className="steps">
          <li>
            <a href="https://docs.docker.com/get-started/get-docker/">Docker</a> downloads the app
            and a Postgres database, and waits until both answer.
          </li>
          <li>
            Open <code>http://localhost:8080</code> and create the first account. It stays on your
            machine.
          </li>
          <li>Start with an example project, or drop your own files.</li>
        </ol>
        <ul className="links">
          <li>
            <a href={`${FILE}/docs/README.md`}>Documentation</a>
          </li>
          <li>
            <a href={`${FILE}/docs/moving.md`}>Bring projects from Label Studio, CVAT and others</a>
          </li>
          <li>
            <a href={`${FILE}/infrastructure/README.md`}>Servers, Kubernetes and AWS</a>
          </li>
          <li>
            <a href={`${FILE}/infrastructure/offline.md`}>Without internet</a>
          </li>
          <li>
            <a href={`${REPO}/issues`}>Questions and bugs</a>
          </li>
          <li>
            <a href={`${FILE}/LICENSE`}>Apache 2.0 license</a>
          </li>
        </ul>
      </div>
    </section>
  );
}
