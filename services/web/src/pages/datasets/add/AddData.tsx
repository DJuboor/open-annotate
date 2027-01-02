/** All ways to bring data into a dataset: files first, because that is what most people have. */
import {
  Code2,
  Database,
  Link2,
  type LucideIcon,
  MessagesSquare,
  Rows3,
  Table2,
} from "lucide-react";
import { FileDrop, type FoundFile } from "@/ui";
import type { Dataset } from "../words";
import { FromAddresses } from "./FromAddresses";
import { FromBucket } from "./FromBucket";
import { FromCode } from "./FromCode";
import { FromFiles, useDropped } from "./FromFiles";
import { FromHub } from "./FromHub";
import { FromTable } from "./FromTable";

interface Way {
  id: string;
  name: string;
  about: string;
  /** What to know about it, for who asks. */
  hint: string;
  icon: LucideIcon;
}

export const OTHERS: Way[] = [
  {
    id: "bucket",
    name: "Storage bucket",
    about: "S3, Google Cloud, Azure",
    hint: "Items point to the files in the bucket. Nothing is copied or changed there.",
    icon: Database,
  },
  {
    id: "table",
    name: "Table or archive",
    about: "Excel, CSV, JSON lines, Parquet or ZIP",
    hint: "Each row becomes an item: a text, a chat, responses to compare, or a file at an address. So does each file in a ZIP.",
    icon: Table2,
  },
  {
    id: "addresses",
    name: "Web addresses",
    about: "One link per line",
    hint: "Files are not copied, so each address has to stay reachable for the people who label and for this server.",
    icon: Link2,
  },
  {
    id: "hub",
    name: "Hugging Face Hub",
    about: "Rows of a public dataset",
    hint: "Copies the rows, with pictures and sound. The videos of LeRobot episodes stay on the Hub.",
    icon: Rows3,
  },
  {
    id: "traces",
    name: "Agent traces",
    about: "LangSmith, Langfuse, OpenTelemetry",
    hint: "Each becomes a chat with its steps and tool calls. Logs of OpenAI or Anthropic requests work as well.",
    icon: MessagesSquare,
  },
  {
    id: "code",
    name: "From code",
    about: "With the Python package",
    hint: "For data that arrives regularly, or metadata that only a program knows.",
    icon: Code2,
  },
];

export interface WayProps {
  dataset: Dataset;
  onWay: (way: string) => void;
}

export function AddData({ dataset, way, onWay }: WayProps & { way: string }) {
  const { datasetId, files, drop } = useDropped();
  const waiting = datasetId === dataset.id ? files : [];
  const take = (found: FoundFile[]) => {
    drop(dataset.id, [...waiting, ...found]);
    if (way !== "files") onWay("files");
  };
  return (
    <FileDrop page hint={`Drop to add to ${dataset.name}`} onFiles={take} className="min-h-full">
      {way === "files" ? (
        <div className="max-w-5xl">
          <FromFiles dataset={dataset} onWay={onWay} />
          {!waiting.length && <Others onWay={onWay} />}
        </div>
      ) : (
        <div className="max-w-4xl" key={way}>
          {way === "table" && <FromTable dataset={dataset} onWay={onWay} kind="table" />}
          {way === "traces" && <FromTable dataset={dataset} onWay={onWay} kind="traces" />}
          {way === "bucket" && <FromBucket dataset={dataset} onWay={onWay} />}
          {way === "hub" && <FromHub dataset={dataset} onWay={onWay} />}
          {way === "addresses" && <FromAddresses dataset={dataset} onWay={onWay} />}
          {way === "code" && <FromCode dataset={dataset} onWay={onWay} />}
        </div>
      )}
    </FileDrop>
  );
}

function Others({ onWay }: { onWay: (way: string) => void }) {
  return (
    <>
      <h2 className="mt-12 mb-3 font-[620] text-heading">Other sources</h2>
      <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {OTHERS.map(({ id, name, about, icon: Icon }) => (
          <li key={id}>
            <button
              type="button"
              onClick={() => onWay(id)}
              className="flex w-full items-center gap-4 rounded-md bg-pressed/60 px-4 py-3.5 text-left transition-colors hover:bg-pressed"
            >
              <Icon className="size-5 shrink-0 text-ink-2" strokeWidth={1.75} aria-hidden />
              <span className="min-w-0">
                <span className="block font-[600] text-body">{name}</span>
                <span className="block truncate text-ink-3 text-small">{about}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}
