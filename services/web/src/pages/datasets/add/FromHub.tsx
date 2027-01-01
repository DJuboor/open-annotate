/** Rows of a public dataset on the Hugging Face Hub. */
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { count } from "@/lib/format";
import { Button, Field, Input, LoadError, Notice, Select } from "@/ui";
import { kindsIn } from "../words";
import { Intro, type WayProps } from "./AddData";
import { Columns } from "./Columns";
import { Episodes, episodesIn, importEpisodes } from "./Episodes";
import {
  Examples,
  type Import,
  ImportResult,
  Looking,
  look,
  Problems,
  repeatsOf,
  useImport,
} from "./Result";

/** The name in whatever somebody pasted: an address of the Hub, or the name alone. */
const repoIn = (typed: string): string =>
  typed
    .trim()
    .replace(/^https?:\/\/(www\.)?huggingface\.co\/(datasets\/)?/, "")
    .replace(/[/?#]+(viewer|tree|blob|resolve).*$|[/?#]+$/, "");

export function FromHub({ dataset }: WayProps) {
  const [typed, setTyped] = useState("");
  const [asked, setAsked] = useState<{ repo: string; config: string; split: string } | null>(null);
  const [columns, setColumns] = useState<Record<string, string>>({});
  const [limit, setLimit] = useState("1000");
  const [episodes, setEpisodes] = useState<string | null>(null);
  const importing = useImport();
  const wanted: Import | null = asked && { source: "huggingface", ...asked, columns, limit: 1 };
  const {
    data: preview,
    error,
    refetch,
    isFetching,
  } = useQuery({
    queryKey: ["import-preview", dataset.id, wanted],
    queryFn: ({ signal }) => look({ dataset_id: dataset.id }, wanted!, signal),
    enabled: !!wanted,
    placeholderData: (before) => before,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  const robots = preview?.episodes ?? null;
  const most =
    robots === null
      ? Math.min(Math.max(Math.floor(Number(limit)) || 0, 0), 1_000_000)
      : episodesIn(episodes, robots);
  if (importing.job) return <ImportResult job={importing.job} onAgain={importing.again} />;
  const isShown = !!asked && !!preview;
  const configs = preview?.configs ?? {};
  return (
    <div>
      <Intro title="Hugging Face Hub">
        Copies rows of a public dataset. Pictures and sound are copied as well. A dataset of LeRobot
        comes in as episodes, whose videos stay on the Hub.
      </Intro>
      <form
        className="flex max-w-xl items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setColumns({});
          setEpisodes(null);
          setAsked({ repo: repoIn(typed), config: "default", split: "train" });
        }}
      >
        <Field label="Name or address of the dataset" className="flex-1">
          <Input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder="stanfordnlp/imdb"
            autoFocus
          />
        </Field>
        <Button type="submit" variant={isShown ? "secondary" : "primary"} disabled={!typed.trim()}>
          Look inside
        </Button>
      </form>
      <div className="mt-5 space-y-5">
        {error ? (
          <LoadError error={error} retry={refetch} />
        ) : asked && (!preview || (isFetching && preview.config == null)) ? (
          <Looking>Reading the first rows of {asked.repo}</Looking>
        ) : (
          isShown && (
            <>
              {preview.problem && !preview.columns.length && (
                <Notice tone="bad">{preview.problem}</Notice>
              )}
              {Object.keys(configs).length > 0 && (
                <div className="flex flex-wrap gap-3">
                  {Object.keys(configs).length > 1 && (
                    <Field label="Part">
                      <Select
                        className="w-52"
                        value={preview.config}
                        onChange={(config) => {
                          setColumns({});
                          setAsked({ ...asked, config });
                        }}
                        options={Object.keys(configs).map((c) => ({ value: c, label: c }))}
                      />
                    </Field>
                  )}
                  <Field label="Split">
                    <Select
                      className="w-40"
                      value={preview.split}
                      onChange={(split) =>
                        setAsked({ ...asked, config: preview.config ?? asked.config, split })
                      }
                      options={(configs[preview.config ?? ""] ?? []).map((s) => ({
                        value: s,
                        label: s,
                      }))}
                    />
                  </Field>
                  <Field label="How many rows">
                    <Input
                      type="number"
                      min={1}
                      className="w-32"
                      value={limit}
                      onChange={(e) => setLimit(e.target.value)}
                    />
                  </Field>
                </div>
              )}
              {robots !== null && <Episodes all={robots} typed={episodes} onChange={setEpisodes} />}
              {preview.columns.length > 0 && (
                <>
                  <p className="num font-[620] text-heading">
                    {preview.count
                      ? `The first rows are ${kindsIn(preview.kinds)}`
                      : "Which column should people label?"}
                  </p>
                  {preview.repeated > 0 && (
                    <p className="text-body text-ink-2">{repeatsOf(preview.repeated)}.</p>
                  )}
                  <Examples preview={preview} />
                  <Columns preview={preview} onChange={setColumns} />
                </>
              )}
              <Problems errors={preview.errors} failed={preview.failed} notes={preview.notes} />
              {preview.count > 0 && (
                <Button
                  size="lg"
                  variant="primary"
                  disabled={!most || isFetching}
                  loading={importing.isStarting}
                  onClick={() =>
                    void importing.start(dataset.id, {
                      source: "huggingface",
                      repo: asked.repo,
                      config: preview.config ?? asked.config,
                      split: preview.split ?? asked.split,
                      columns,
                      limit: most,
                    })
                  }
                >
                  {robots !== null
                    ? importEpisodes(most)
                    : `Import ${most === 1 ? "1 row" : `up to ${count(most)} rows`}`}
                </Button>
              )}
            </>
          )
        )}
      </div>
    </div>
  );
}
