/** Starting from something pasted or a file: names, COCO, YOLO, Label Studio, or a schema as text. */
import { FileUp } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useOrg } from "@/shell/me";
import {
  Badge,
  Button,
  ClassName,
  chooseFiles,
  Field,
  FileDrop,
  type FoundFile,
  Input,
  messageOf,
  Notice,
  Spinner,
  Textarea,
} from "@/ui";
import { sizeOf } from "./contents";
import { useCreate } from "./create";
import { treeOf } from "./edits";
import { type Imported, importText, textOf } from "./imported";
import { modalityOf, SchemaPicture } from "./SchemaPicture";

const EXAMPLE = "Vehicle\n  Car\n  Bus\nPerson\nTraffic light";

export function Paste() {
  const org = useOrg();
  const { create, creating } = useCreate();
  const [text, setText] = useState("");
  const [name, setName] = useState("");
  const [file, setFile] = useState("");
  const [found, setFound] = useState<Imported | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [reading, setReading] = useState(false);

  useEffect(() => {
    let current = true;
    setReading(true);
    const timer = setTimeout(() => {
      importText(text, org.id).then(
        (result) => {
          if (!current) return;
          setFound(result);
          setError(null);
          setReading(false);
        },
        (e) => {
          if (!current) return;
          setFound(null);
          setError(e);
          setReading(false);
        },
      );
    }, 300);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [text, org.id]);

  const take = async ([first]: FoundFile[]) => {
    if (!first) return;
    try {
      setText(await textOf(first.file));
      setFile(first.file.name);
      if (!name) setName(first.file.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " "));
    } catch (e) {
      setError(e);
    }
  };
  return (
    <FileDrop onFiles={take} hint="Drop to read its classes" className="grid gap-8 lg:grid-cols-2">
      <div>
        <Field
          label="Class names, a configuration or a schema"
          hint="One class in each line, indented below its parent. Also reads a COCO or YOLO file, a Label Studio configuration, and a label schema as YAML or JSON."
          error={error ? messageOf(error) : null}
        >
          <Textarea
            autoFocus
            rows={14}
            spellCheck={false}
            placeholder={EXAMPLE}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setFile("");
            }}
            className="font-mono text-small"
          />
        </Field>
        <div className="mt-3 flex items-center gap-3">
          <Button
            size="sm"
            icon={FileUp}
            onClick={() =>
              void chooseFiles({ accept: ".txt,.json,.yaml,.yml,.xml,.names,.csv" }).then(take)
            }
          >
            Choose a file
          </Button>
          {file && <span className="truncate text-ink-3 text-small">{file}</span>}
        </div>
      </div>
      <div className="min-w-0 lg:pt-7">
        {found ? (
          <Result
            found={found}
            name={name}
            onName={setName}
            creating={creating}
            create={() =>
              create(name.trim() || "New label schema", found.schema, {
                modality: found.modality,
              })
            }
          />
        ) : text && reading ? (
          <Spinner className="text-ink-3" />
        ) : (
          <p className="text-ink-3 text-small">What was found appears here.</p>
        )}
      </div>
    </FileDrop>
  );
}

function Result({
  found,
  name,
  onName,
  create,
  creating,
}: {
  found: Imported;
  name: string;
  onName: (name: string) => void;
  create: () => void;
  creating: boolean;
}) {
  const { schema, from, modality, notes } = found;
  const empty = !schema.classes.length && !schema.questions.length;
  const names = useMemo(
    () => [
      ...treeOf(schema.classes)
        .slice(0, 100)
        .map(({ item: c }) =>
          c.kinds.length ? (
            <ClassName key={c.id} name={c.name} color={c.color} />
          ) : (
            <span key={c.id} className="mt-1 basis-full font-[580] text-ink">
              {c.name}
            </span>
          ),
        ),
      ...schema.questions.slice(0, 20).map((q) => <span key={q.id}>{q.title}</span>),
    ],
    [schema],
  );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        create();
      }}
    >
      <div className="flex flex-col gap-5">
        <SchemaPicture
          schema={schema}
          modality={modality ?? modalityOf(schema)}
          className="w-full max-w-md"
        />
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 font-[580] text-body">
            {sizeOf(schema)} <Badge>{from}</Badge>
          </p>
          <div className="mt-2 flex max-h-64 flex-wrap gap-x-4 gap-y-1 overflow-y-auto text-ink-2 text-small">
            {names}
          </div>
        </div>
      </div>
      {notes.length > 0 && (
        <Notice tone="warn" title="Look at these" className="mt-5">
          <ul className="mt-1 list-disc space-y-1 pl-4">
            {notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </Notice>
      )}
      <div className="mt-6 flex items-end gap-2">
        <Field label="Name" className="flex-1">
          <Input
            value={name}
            placeholder="New label schema"
            onChange={(e) => onName(e.target.value)}
          />
        </Field>
        <Button type="submit" variant="primary" loading={creating} disabled={empty}>
          Create label schema
        </Button>
      </div>
    </form>
  );
}
