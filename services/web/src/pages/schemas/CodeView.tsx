/** The label schema as text, to keep in git, to change with other tools, and to put back. */
import { Download, FileUp } from "lucide-react";
import { useEffect, useState } from "react";
import { http } from "@/api/client";
import { saveFile } from "@/lib/save";
import { useOrg } from "@/shell/me";
import {
  Button,
  CopyButton,
  chooseFiles,
  FileDrop,
  type FoundFile,
  messageOf,
  Notice,
  Segmented,
  Textarea,
  toast,
} from "@/ui";
import { useDraft, useDraftState } from "./draft";
import { importText, textOf } from "./imported";

type Format = "yaml" | "json";

export function CodeView() {
  const draft = useDraft();
  const org = useOrg();
  const id = useDraftState((s) => s.detail.id);
  const name = useDraftState((s) => s.detail.name);
  const revision = useDraftState((s) => s.detail.revision);
  const [format, setFormat] = useState<Format>("yaml");
  const [code, setCode] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const changed = code !== null && text !== code;

  // biome-ignore lint/correctness/useExhaustiveDependencies: the revision says when to read it again
  useEffect(() => {
    let current = true;
    void draft
      .flush()
      .then(() =>
        http.GET("/ontologies/{ontology_id}/code", {
          params: { path: { ontology_id: id }, query: { format } },
          parseAs: "text",
        }),
      )
      .then(
        ({ data }) => {
          if (!current) return;
          setCode(data as string);
          setText(data as string);
          setError(null);
        },
        (e) => current && setError(e),
      );
    return () => {
      current = false;
    };
  }, [draft, id, format, revision]);

  const use = async () => {
    setBusy(true);
    try {
      const found = await importText(text, org.id);
      if (!found) throw new Error("There is nothing in it");
      draft.change(() => found.schema);
      await draft.flush();
      setError(null);
      setCode(text);
      const { problems } = draft.store.getState();
      toast(
        problems.length
          ? `It is the draft now, with ${problems.length} to correct`
          : "It is the draft now",
        draft.undoLast,
      );
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const take = async ([first]: FoundFile[]) => {
    if (!first) return;
    try {
      setText(await textOf(first.file));
      setError(null);
    } catch (e) {
      setError(e);
    }
  };
  return (
    <FileDrop
      onFiles={take}
      disabled={draft.readOnly}
      hint="Drop to read it"
      className="flex min-h-0 flex-1 flex-col"
    >
      <div className="mx-auto flex min-h-0 w-full max-w-5xl flex-1 flex-col px-4 pt-4 pb-4 sm:px-8">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Segmented
            aria-label="Format"
            size="sm"
            value={format}
            onChange={setFormat}
            options={[
              { value: "yaml", label: "YAML" },
              { value: "json", label: "JSON" },
            ]}
          />
          <CopyButton text={text} />
          <Button size="sm" icon={Download} onClick={() => saveFile(`${name}.${format}`, text)}>
            Download
          </Button>
          {!draft.readOnly && (
            <Button
              size="sm"
              icon={FileUp}
              onClick={() =>
                void chooseFiles({ accept: ".yaml,.yml,.json,.txt,.xml,.names" }).then(take)
              }
            >
              Open a file
            </Button>
          )}
        </div>
        {error !== null && (
          <Notice tone="bad" className="mb-3">
            {messageOf(error)}
          </Notice>
        )}
        <Textarea
          aria-label="The label schema as text"
          spellCheck={false}
          readOnly={draft.readOnly}
          value={text}
          onChange={(e) => setText(e.target.value)}
          className="max-h-none min-h-0 flex-1 resize-none whitespace-pre font-mono text-caption leading-relaxed pointer-coarse:text-[1rem]"
        />
        {!draft.readOnly && (
          <div className="mt-3 flex min-h-10 flex-wrap items-center gap-2">
            {changed ? (
              <>
                <p className="min-w-56 flex-1 text-small">This is not the draft yet.</p>
                <Button onClick={() => setText(code)}>Discard what I changed</Button>
                <Button variant="primary" loading={busy} onClick={use}>
                  Use as the draft
                </Button>
              </>
            ) : (
              <p className="text-pretty text-ink-3 text-small">
                Change it here, or paste or open another one. Keep the ids of what people labeled
                already: labels refer to them.
              </p>
            )}
          </div>
        )}
      </div>
    </FileDrop>
  );
}
