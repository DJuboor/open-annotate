/** All ways to bring data into a dataset: files first, because that is what most people have. */
import {
  ArrowLeft,
  Code2,
  Database,
  Link2,
  type LucideIcon,
  MessagesSquare,
  Rows3,
  Table2,
} from "lucide-react";
import type { ReactNode } from "react";
import { FileDrop, type FoundFile, TextButton } from "@/ui";
import type { Dataset } from "../words";
import { FromAddresses } from "./FromAddresses";
import { FromBucket } from "./FromBucket";
import { FromCode } from "./FromCode";
import { FromFiles, useDropped } from "./FromFiles";
import { FromHub } from "./FromHub";
import { FromTable } from "./FromTable";

const OTHERS: { id: string; name: string; about: string; icon: LucideIcon }[] = [
  {
    id: "bucket",
    name: "Storage bucket",
    about: "S3, Google Cloud, Azure. Files stay there",
    icon: Database,
  },
  {
    id: "table",
    name: "Table or archive",
    about: "Excel, CSV, JSON lines, Parquet or ZIP",
    icon: Table2,
  },
  { id: "addresses", name: "Web addresses", about: "One link to a file on each line", icon: Link2 },
  { id: "hub", name: "Hugging Face Hub", about: "Rows of a public dataset", icon: Rows3 },
  {
    id: "traces",
    name: "Agent traces",
    about: "LangSmith, Langfuse, OpenTelemetry",
    icon: MessagesSquare,
  },
  { id: "code", name: "From code", about: "With the Python package", icon: Code2 },
];
export const WAYS = [{ id: "files" }, ...OTHERS];

export interface WayProps {
  dataset: Dataset;
  onWay: (way: string) => void;
}

export function AddData(props: WayProps & { way: string }) {
  const { dataset, way, onWay } = props;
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
        <OtherWay {...props} />
      )}
    </FileDrop>
  );
}

function OtherWay({ dataset, way, onWay }: WayProps & { way: string }) {
  const props = { dataset, onWay };
  return (
    <div className="max-w-4xl" key={way}>
      <TextButton
        onClick={() => onWay("files")}
        className="mb-4 inline-flex items-center gap-1.5 text-body pointer-coarse:min-h-11"
      >
        <ArrowLeft className="size-4" aria-hidden />
        Other ways to add data
      </TextButton>
      {way === "table" && <FromTable {...props} kind="table" />}
      {way === "traces" && <FromTable {...props} kind="traces" />}
      {way === "bucket" && <FromBucket {...props} />}
      {way === "hub" && <FromHub {...props} />}
      {way === "addresses" && <FromAddresses {...props} />}
      {way === "code" && <FromCode {...props} />}
    </div>
  );
}

/** The heading of a way, and what it is for. */
export function Intro({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mb-6">
      <h2 className="font-[620] text-heading">{title}</h2>
      <p className="mt-1 max-w-[62ch] text-pretty text-body text-ink-2">{children}</p>
    </div>
  );
}

function Others({ onWay }: { onWay: (way: string) => void }) {
  return (
    <>
      <h2 className="mt-12 mb-3 font-[620] text-heading">Or bring them from somewhere else</h2>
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
