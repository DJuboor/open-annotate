# OpenAnnotate from Python, the shell and agents

Add data, start projects, bring in suggestions of your models, and get labels back. Works with
your own OpenAnnotate server and Python 3.11 or newer.

```console
pip install openannotate-sdk
openannotate login https://labels.example.com
```

`login` asks for an API key, which you make in the settings under API keys. Scripts can set
`OPENANNOTATE_URL` and `OPENANNOTATE_API_KEY` instead. Pictures and masks as arrays need
`openannotate-sdk[images]`, Lance tables need `openannotate-sdk[lance]`, and agents need
`openannotate-sdk[mcp]`.

## A whole project in one file

Run it as often as you like: it changes what is different, and nothing is there twice.

```python
import openannotate as oa

client = oa.Client()
mails = client.datasets.create("Mails", exist_ok=True)
mails.add([{"id": "m-1", "text": "Where is my parcel?"}, {"id": "m-2", "text": "It broke."}])

schema = oa.Schema(
    questions=[oa.Question("Topic", ["Billing", "Delivery", "Quality"])],
    classes=[oa.Class("Product", "span")],
)
project = client.projects.create(
    "Mail topics",
    dataset=mails,
    schema=schema,
    instructions="Choose what the customer wants solved first.",
    labels_per_item=2,
    review_percent=0,
    exist_ok=True,
)


def keywords(task):
    return {"topic": "delivery"} if "parcel" in task.text else None


project.suggest(keywords)
for person in ["ada@example.com", "lena@example.com"]:
    project.add_person(person)
print("Label at", project.url)

project.wait()
for row in project.rows():
    print(row["text"], row["label_topic"], row["label_agreement"])
```

- `add` also takes folders, files, tables (Excel, CSV, JSON Lines, Parquet, pandas, Hugging Face
  datasets, [Lance](#a-lance-table-and-labels-as-its-columns)), ZIP and TAR archives and `s3://`
  addresses. Files go straight to storage, many at once. When it is interrupted, run it again: only
  what is missing is sent.
- A table that names the files beside it in a folder, or items that are here, says more about them.
  Its columns become metadata, and a column with classes becomes tags.
- The server can also read a public dataset of the Hugging Face Hub by itself, with
  `mails.add_huggingface("stanfordnlp/imdb", limit=500).wait()`, or a
  [bucket](https://github.com/DJuboor/open-annotate/blob/main/docs/data.md#use-files-in-a-bucket).
- A project has the items that its dataset had when it began. After `mails.add(…)` in another script,
  `project.add(mails)` brings in the new ones and leaves the others alone.
- `rows` are dicts, for `pandas.DataFrame(rows)` or `datasets.Dataset.from_list(rows)`.
- `schema.save("mails.json")` and `oa.Schema.load("mails.json")` keep the schema in a file beside
  your code. After a change, the next run publishes it as a new version.
- `suggest` also takes a [connected model](#your-own-model-in-the-editor).

## From a project to a training set

```python
photos = client.datasets.create("Photos")
photos.add("photos/", metadata={"camera": "north"})
classes = [oa.Class("Car", "bbox"), oa.Class("Road", "mask")]
street = client.projects.create("Street", dataset=photos, schema=classes)

project.export("openannotate", "training/")
for task in project.tasks("done"):
    print(task.text, [label.value for label in task.labels])
```

`client.formats()` lists the formats, among them COCO, YOLO, Hugging Face and preference pairs.
Splits and files come along with `splits={"train": 0.9, "val": 0.1}, media=True`. With
`keep_together="metadata:video"`, all frames of a video are in the same split; `"folder"` does that
for the files of a folder.

## Suggestions, and how good they are

```python
labels = {"m-1": oa.answer("Topic", "Delivery", confidence=0.9), "m-2": {"Topic": "Billing"}}
project.import_labels(labels, source="my-model-v3")
project.evaluate("my-model-v3")["accuracy"]
```

People see them in the editor, correct them, and `evaluate` compares. There are functions for every
kind of label: `box`, `polygon`, `line`, `keypoints`, `mask`, `cuboid`, `table`, `span`,
`segment`, `relation` and `answer`.

## A Lance table, and labels as its columns

Here `clips.lance` has the columns `id`, `video` (blobs), `prompt` and `embedding`:

```python
clips = client.datasets.create("Clips")
clips.add("clips.lance")
follows = oa.Question("Follows prompt", ["Yes", "Partly", "No"])
review = client.projects.create("Clip review", dataset=clips, schema=[follows])
print("Label at", review.url)
```

When people have labeled some, write what they said next to the clips, and read a batch for
training:

```python
table = review.write_labels("clips.lance", tag="clip-review-1")
good = table.to_table(["id", "prompt"], filter="label_follows_prompt = 'yes'", with_row_id=True)
batch = table.read_blobs("video", ids=good["_rowid"].to_pylist()[:16])
```

This adds columns and leaves the files with the clips alone. `lance.dataset("clips.lance",
version="clip-review-1")` is that state for as long as the tag exists. Which columns there are:
[Lance tables](https://github.com/DJuboor/open-annotate/blob/main/docs/data.md#lance-tables).

## Your own model in the editor

```python
def topic(text):
    return oa.answer("Topic", "Delivery" if "parcel" in text else "Quality", confidence=0.8)


server = oa.serve(topic, takes="text", port=8009, background=True)
model = client.models.connect("keywords", server.url)
project.suggest(model)
```

Connecting a model needs a key of an owner or admin, and the server has to reach its address. In a
script, leave `background` out and it runs until you stop it. `model.disconnect()` takes it off the
list again; what it suggested stays.

A second function lets the model learn while people label, and it is asked about open items again
after that. [An example with scikit-learn](https://github.com/DJuboor/open-annotate/blob/main/docs/models.md#let-your-model-learn-along).

```python
seen = {}


def remembered(text):
    return oa.answer("Topic", seen[text]) if text in seen else None


def remember(examples):
    seen.update({e.item: e.answers["topic"] for e in examples})


server = oa.serve(remembered, takes="text", learn=remember, port=0, background=True)
project.teach(client.models.connect("memory", server.url))
```

## The command

```console
openannotate label mails.jsonl --choose Billing,Delivery,Quality
openannotate upload photos/ --to "Street photos"
openannotate projects
openannotate projects mails
openannotate import labels.jsonl --to mails --source my-model-v3
openannotate export mails training-2/ --splits train=0.9,val=0.1
openannotate models
```

`label` makes a dataset and a project from a file and prints where to label. Every command has
`--json` for programs and `--help`.

## Agents

`openannotate mcp` is an MCP server that uses your login. Agents can look at projects and quality,
add items, create projects, assign work, suggest labels, find where people disagree, and export.

```json
{
  "mcpServers": {
    "openannotate": {
      "command": "uvx",
      "args": ["--from", "openannotate-sdk[mcp]", "openannotate", "mcp", "--name", "my-agent"]
    }
  }
}
```

What an agent labels is always a suggestion under the name you give it here, never the work of a
person. It reads the open tasks in the order in which people get them, without those it has suggested
something for. No tool deletes anything, and with `--read-only` agents can only look. To suggest
labels, the API key needs the role **Manager**. To look, **Viewer** is enough.

## Everything else

Each function explains itself with an example, such as `help(oa.Project.export)`. What has no
function of its own is one request away, with the paths of `/api/docs` on your server:

```python
client.request("GET", f"/projects/{project.id}/stats", days=7)["progress"]
```

Errors are `oa.OpenAnnotateError` and say what the server said. Set `OPENANNOTATE_TEST_PYTHON` or
have uv, and `just test-sdk` runs every example here against a server.
