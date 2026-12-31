/** Links to files that are on the web already, one on each line. */
import { useState } from "react";
import { http, type Schemas } from "@/api/client";
import { count, percent, plural } from "@/lib/format";
import {
  Button,
  Field,
  MODALITIES,
  type Modality,
  Select,
  Textarea,
  Thumb,
  toastError,
} from "@/ui";
import { refreshItems } from "../data";
import { itemsOf } from "../words";
import { Intro, type WayProps } from "./AddData";
import { Done, Problems } from "./Result";

const TOGETHER = 1000;

/** The addresses in a text, each once, and the lines that hold something else. */
export function addressesIn(text: string): {
  found: string[];
  wrong: { row: number; key: string }[];
} {
  const found = new Set<string>();
  const wrong: { row: number; key: string }[] = [];
  text.split("\n").forEach((line, i) => {
    const address = line.trim();
    if (!address) return;
    if (/^(https?|s3|gs|az):\/\/[^\s/]+\/\S+$/.test(address)) found.add(address);
    else wrong.push({ row: i + 1, key: address });
  });
  return { found: [...found], wrong };
}

const PICTURE = /\.(jpe?g|png|webp|gif|avif|bmp)([?#]|$)/i;

/** The first addresses of pictures as pictures, which shows at once whether they can be reached. */
function FirstOnes({ found }: { found: string[] }) {
  const shown = found.filter((a) => /^https?:/.test(a) && PICTURE.test(a)).slice(0, 6);
  if (!shown.length) return null;
  return (
    <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
      {shown.map((thumb_url) => (
        <Thumb
          key={thumb_url}
          item={{ modality: "image", thumb_url }}
          className="aspect-square w-full rounded-sm"
        />
      ))}
    </div>
  );
}

export function FromAddresses({ dataset }: WayProps) {
  const [text, setText] = useState("");
  const [kind, setKind] = useState("auto");
  const [share, setShare] = useState<number | null>(null);
  const [done, setDone] = useState<Schemas["ItemsAdded"] | null>(null);
  const { found, wrong } = addressesIn(text);

  const add = async () => {
    const all: Schemas["ItemsAdded"] = { created: 0, updated: 0, errors: [] };
    try {
      for (let from = 0; from < found.length; from += TOGETHER) {
        setShare(from / found.length);
        const { data } = await http.POST("/datasets/{dataset_id}/items", {
          params: { path: { dataset_id: dataset.id } },
          body: {
            items: found.slice(from, from + TOGETHER).map((uri) => ({
              key: uri,
              uri,
              modality: kind === "auto" ? null : (kind as Modality),
            })),
          },
        });
        all.created += data!.created;
        all.updated += data!.updated;
        all.errors.push(...data!.errors.map((e) => ({ ...e, row: e.row + from })));
      }
      setDone(all);
    } catch (error) {
      toastError(error);
    }
    setShare(null);
    await refreshItems();
  };

  if (done) {
    return (
      <Done
        title={`${itemsOf(done.created)} added`}
        isGood={done.created + done.updated > 0}
        onAgain={() => {
          setDone(null);
          setText("");
        }}
      >
        {done.updated > 0 && (
          <p className="num text-body text-ink-2">{itemsOf(done.updated)} here already</p>
        )}
        <Problems
          errors={done.errors
            .slice(0, 50)
            .map(({ key, message }) => ({ key: key ?? undefined, message }))}
          failed={done.errors.length}
          notes={[]}
        />
      </Done>
    );
  }
  return (
    <div className="max-w-2xl">
      <Intro title="Web addresses">
        Files are shown from where they are and are not copied, so each address has to stay
        reachable for the people who label and for this server.
      </Intro>
      <div className="space-y-4">
        <Field
          label="Addresses, one on each line"
          error={
            wrong.length
              ? `${plural(wrong.length, "line is", "lines are")} not an address of a file, the first is line ${count(wrong[0]!.row)}: ${wrong[0]!.key.slice(0, 80)}`
              : null
          }
        >
          <Textarea
            rows={8}
            autoFocus
            spellCheck={false}
            className="font-mono text-small"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={
              "https://example.com/pictures/0001.jpg\nhttps://example.com/pictures/0002.jpg"
            }
          />
        </Field>
        <Field
          label="Kind"
          hint="Choose one when the addresses do not end in .jpg, .mp4 and so on."
          className="max-w-60"
        >
          <Select
            value={kind}
            onChange={setKind}
            options={[
              { value: "auto", label: "By the ending of each" },
              ...Object.entries(MODALITIES)
                .filter(([id]) => id !== "chat")
                .map(([value, { name }]) => ({ value, label: name })),
            ]}
          />
        </Field>
        <FirstOnes found={found} />
        <Button
          size="lg"
          variant="primary"
          disabled={!found.length || share !== null}
          loading={share !== null}
          onClick={add}
        >
          {share
            ? `Adding, ${percent(share)}`
            : found.length
              ? `Add ${itemsOf(found.length)}`
              : "Add items"}
        </Button>
      </div>
    </div>
  );
}
