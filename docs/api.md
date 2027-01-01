# API

With the API your programs add data, start projects, bring in what a model suggests, and fetch
finished labels. Everything the web app does goes through it, so everything you can click can also
be called.

Call it over HTTP from [any language](#a-project-from-the-shell), use the
[Python package](#a-project-from-python), let [webhooks](#webhooks) call you, or use
[the command](#the-command-and-agents) without code.

Your own server describes every route at `/api/docs`. The same as OpenAPI is at
`/api/v1/openapi.json`, for making a client in another language.

## Get a key

1. Open **Settings**, then **API keys**, and choose **New API key**. This needs an owner or admin.
2. Give it a **Name**, a **Role** and a date on which it expires. **Manager** is right for scripts
   that add data, run projects and export. With a role that opens only some projects, choose the
   **Projects** too.
3. Copy the key. It is shown only once. The page has a command to try it, and says when the first
   request arrived.

Then try it:

```bash
export OPENANNOTATE_URL="http://localhost:8080"
export OPENANNOTATE_API_KEY="paste the key here"
curl --header "Authorization: Bearer $OPENANNOTATE_API_KEY" "$OPENANNOTATE_URL/api/v1/me"
```

The answer names the organization and lists what the key may do. What to know about keys:

- A key belongs to one organization and has a [role](administration.md#what-each-role-may-do), like
  a person. It stands in the list of members under its name, and what it does is in the audit log
  under that name.
- It keeps working when the person who made it leaves, unless it is revoked with them. Revoking it
  stops it at once.
- Its role and its projects can be changed later under **Settings**, **API keys**, or by a person who
  is signed in with `PATCH /api/v1/api-keys/{api_key_id}`. The key itself stays the same.
- With the role **Annotator** or **Reviewer** it sees only projects that it was added to, as people
  do.
- Keys cannot make other keys, create organizations, or change passwords. That takes a person who
  signed in.

## A project from the shell

This script needs `curl` and `jq`. It adds three texts, starts a project, labels them, and downloads
the result. Normally people do step 3 in the web app; here the key does it.

```bash
#!/usr/bin/env bash
set -euo pipefail

api() { # api METHOD PATH [JSON]
  curl --silent --show-error --fail-with-body --request "$1" "$OPENANNOTATE_URL/api/v1$2" \
    --header "Authorization: Bearer $OPENANNOTATE_API_KEY" \
    --header "Content-Type: application/json" ${3:+--data "$3"}
}
wait_for() { # wait_for JOB_ID
  local state=queued
  while [[ $state == queued || $state == running ]]; do
    sleep 0.5
    state=$(api GET "/jobs/$1" | jq -r .state)
  done
  [[ $state == succeeded ]] || { api GET "/jobs/$1" | jq -r .error >&2; return 1; }
}

org=$(api GET /me | jq -r '.organizations[0].id')
# 1. Add data. The key of an item is your own id: adding it again changes the item.
dataset=$(api POST "/orgs/$org/datasets" '{"name": "Mails"}' | jq -r .id)
api POST "/datasets/$dataset/items" '{"items": [
  {"key": "m-1", "content": {"text": "Where is my parcel?"}},
  {"key": "m-2", "content": {"text": "It broke after a day."}},
  {"key": "m-3", "content": {"text": "The parcel never came."}}
]}' | jq --compact-output .

# 2. Start a project with one question about every item.
project=$(api POST "/orgs/$org/projects" '{
  "name": "Mail topics", "modality": "text", "dataset_id": "'"$dataset"'",
  "workflow": {"labels_per_item": 1, "review_percent": 0},
  "label_schema": {"questions": [{
    "id": "topic", "title": "Topic", "type": "select", "required": true,
    "options": [{"id": "delivery", "name": "Delivery"}, {"id": "quality", "name": "Quality"}]
  }]}
}' | jq -r .id)
wait_for "$(api GET "/projects/$project/batches" | jq -r '.[0].job.id')"
echo "People label at $OPENANNOTATE_URL/projects/$project"

# 3. Take one task after the other and submit an answer, until none is left.
while task=$(api POST "/projects/$project/next" '{}') && [[ -n $task ]]; do
  topic=quality
  [[ $(jq -r .item.content.text <<< "$task") == *parcel* ]] && topic=delivery
  api POST "/tasks/$(jq -r .task.id <<< "$task")/submit" '{
    "base_version": '"$(jq .work.version <<< "$task")"',
    "upserts": [{"id": "'"$(uuidgen)"'", "class_id": "topic", "kind": "answer",
                 "data": {"value": "'"$topic"'"}}]
  }' | jq --compact-output .
done

# 4. Export the finished labels and download them.
export=$(api POST "/projects/$project/exports" '{"name": "First", "format": "openannotate"}')
wait_for "$(jq -r .job.id <<< "$export")"
curl --silent --show-error --fail --location --output labels.zip \
  --header "Authorization: Bearer $OPENANNOTATE_API_KEY" \
  "$OPENANNOTATE_URL/api/v1/exports/$(jq -r .id <<< "$export")/download"
unzip -p labels.zip labels.jsonl | jq --compact-output '[.key, .labels[0].data.value]'

# 5. Archive the project once you no longer need it.
api PATCH "/projects/$project" '{"archived": true}' | jq -r '"Archived \(.name)"'
```

To see the exact form of any label, label one item in the web app and export it as `openannotate`.
The formats are listed in [Data and labels](data.md).

**Files** are sent in three steps: ask for an address with `POST /datasets/DATASET/uploads` and
`{"files": [{"name": "a.jpg", "size": 12345}]}`, `PUT` the bytes to the `url` of the answer with its
`headers`, then add an item with its `uri`. A `url` that begins with `/` is on your server. The
Python package does this for whole folders.

## A project from Python

```console
pip install "openannotate-sdk"
```

Save this as `cars.py` and run `python cars.py photos/ lena@example.com`, with a folder of pictures
and the people who label them, who have to be members already. It brings in what your model thinks,
waits until people are done, and leaves a training set in `training/`. Run it again with more
pictures, and only those are new:

```python
import sys

import openannotate as oa

folder, people = sys.argv[1], sys.argv[2:]


def my_model(task: oa.Task) -> list[oa.Label]:
    """Your model goes here, with task.download(...). This one sees the same car everywhere."""
    return [oa.box("Car", x=10, y=10, w=40, h=20, confidence=0.6)]


client = oa.Client()  # uses OPENANNOTATE_URL and OPENANNOTATE_API_KEY
photos = client.datasets.create("Street photos", exist_ok=True)
photos.add(folder)

project = client.projects.create(
    "Cars", dataset=photos, schema=[oa.Class("Car", "bbox")], review_percent=0, exist_ok=True
)
project.suggest(my_model, source="v1")
for person in people:  # after the suggestions, so that nobody starts without them
    project.add_person(person)
print("Label at", project.url)

project.wait()
project.export("coco", "training/", splits={"train": 0.8, "val": 0.2}, media=True)
print("Mean average precision of the model:", project.evaluate("v1")["mean_ap"])
```

Everything else about the package is in [its own README](../packages/sdk-python/README.md): tables,
masks, buckets, your own model in the editor. For a route without a function there is
`client.request("GET", "/orgs/{org}/members")`.

## What holds for every route

- **Addresses** begin with `/api/v1`. Requests and answers are JSON. Times are UTC, and a time you
  send without a zone is read as UTC.
- **Unknown fields are refused**, so a misspelled name does not go unnoticed.
- **Long lists come in pages.** Tasks, items, jobs, deliveries and the audit log answer with
  `{"items": [...], "next": "ID"}`. Send `next` as `after` to get the following page; it is `null`
  on the last one. `limit` is at most 500. Other lists come whole.
- **Filters** for tasks and items are sent as JSON: `POST /projects/PROJECT/tasks/query` with
  `{"filter": {"states": ["done"]}, "limit": 200}`. `tasks/read` takes the same and also returns
  contents and final labels. `tasks/count` counts, `tasks/edit` changes everything that matches.
- **Coordinates** are pixels of the picture as it is shown, times are milliseconds, and positions in
  text count Unicode code points.

### What is alike

Items can be alike by `look`, `words`, `voice`, `sound` or `shape` (the curves of time series), and
each of these ways has a map. `GET /datasets/DATASET/map?way=voice` says which map that is and which
ways there are; without `way` it is the one that opens first. `POST` to the same address makes it.
`POST /datasets/DATASET/search` finds what is like an item, or what fits a description:

```json
{"item_id": "ITEM", "way": "voice", "limit": 20}
```

Each result says by which `way` it was found. A description, `{"text": "a dog barking"}`, cannot be
compared with voices or curves. Without `way` it is compared in every other way there is.

### Splits of an export

`POST /projects/PROJECT/exports/splits` says what each split would hold before you make the export,
and how many items of `val` and `test` are almost the same as one in `train`, or, of recordings,
have a voice that is also there. `keep_together` is one
of the values that `POST /projects/PROJECT/exports/keep-together` lists, with the same body:

```json
{"format": "coco", "options": {"splits": [{"name": "train", "share": 0.8},
 {"name": "val", "share": 0.2}], "keep_together": "metadata:video"}}
```

`GET` and `POST /projects/PROJECT/training` take `keep_together` too. See
[Keep videos, patients or folders together](data.md#keep-videos-patients-or-folders-together).

### Errors

Every error has the same form. `message` is written for people, `code` for programs, and `fields`
names the fields that are wrong:

```json
{"code": "invalid", "message": "filter.nonsense: Extra inputs are not permitted",
 "fields": [{"path": "filter.nonsense", "message": "Extra inputs are not permitted"}]}
```

| Status | Means | Do |
|---|---|---|
| 401 | No key, or one that is wrong, revoked or expired | Make a new key |
| 403 | The role of the key does not allow it. `message` names the missing right | Use a key with another role |
| 404 | It does not exist, or this key may not see it | Check the id, and whether the key was added to the project |
| 409 | It does not fit the present state, such as a name that is taken | Read `message` |
| 422 | A field is wrong or missing | Read `fields` |
| 429 | Too many attempts to sign in | Wait as many seconds as `Retry-After` says |

Two answers with status 200 can still mean that something is left to do. `submit` lists what is
missing in `problems`, and has then submitted nothing. Adding items lists rows that were not added
in `errors`.

### Jobs

What can take longer runs in the background: imports, exports, model runs, large edits. The answer
has a job with an `id`. Ask `GET /jobs/ID` until `state` is `succeeded`, `failed` or `cancelled`:
`progress` goes from 0 to 1, `result` has the numbers, `error` says in words what went wrong.
`POST /jobs/ID/cancel` stops it. To be told about exports and imports instead of asking, use a
webhook.

### Sending something twice

- Items are found by their `key`, and you choose the `id` of a label. So adding or saving one again
  changes it and makes no second one. Creating a dataset, a project or an export twice makes two.
- A `PUT` to `/tasks/TASK/annotations` needs the `base_version` that you read. If somebody saved in
  between, the answer is 409 and nothing is overwritten.

### Limits

- One request adds at most 1,000 items. For more, send several, or a file to
  `/datasets/DATASET/imports`.
- One request asks for at most 500 upload addresses, and names at most 10,000 tasks or items by id.
  A filter has no limit.
- A file that passes through the server has at most 2 GB, set with `OA_MAX_UPLOAD_MB`.
- Uploaded files that no item uses are deleted after two days.
- There is no limit on how many requests a key may send.

## Webhooks

A webhook sends a `POST` request to your program when something happens. Set one up under
**Settings**, **Webhooks**, **New webhook**: enter the **Address**, choose the events, and copy the
signing secret, which is shown only once.

| Event | When | `payload` |
|---|---|---|
| `task.submitted` | Somebody submitted labels | `project_id`, `task_id`, `user_id`, `annotation_count` |
| `task.completed` | A task is done and its labels are final | `project_id`, `task_id`, `item_id` |
| `task.returned` | A reviewer sent work back | `project_id`, `task_id`, `comment` |
| `task.skipped` | A task was set aside | `project_id`, `task_id`, `reason` |
| `export.ready` | An export finished | `project_id`, `export_id`, `name`, `format`, `task_count`, `annotation_count` |
| `import.finished` | An import finished. For data, only webhooks for all projects get it | `job_id` with `dataset_id` and `name`, or with `project_id` for labels, and how many rows |
| `model.trained` | A model that [learned from the labels](models.md#train-a-model-on-your-labels) of a project is ready | `project_id`, `project_name`, `model_connection_id`, `name`, `pictures`, `found`, `right` |
| `project.completed` | The last open task of a project is done | `project_id`, `name` |

The body is `{"id": ..., "event": ..., "created_at": ..., "payload": {...}}`. The header
`OpenAnnotate-Signature: t=SECONDS,v1=HEX` proves that it is from your server: `v1` is the
HMAC-SHA256 of the time, a dot and the exact body, made with the secret.

This receiver needs nothing but Python. Start it with `WEBHOOK_SECRET=whsec_... python receiver.py`,
enter `http://localhost:9000/` as the address, and choose **Send a test** on the page of the
webhook:

```python
import hashlib
import hmac
import json
import os
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

SECRET = os.environ["WEBHOOK_SECRET"].encode()
seen = set()  # keep these in a database, so that a restart does not forget them


def is_genuine(body: bytes, header: str) -> bool:
    sent = dict(part.split("=", 1) for part in header.split(",") if "=" in part)
    signed = sent.get("t", "").encode() + b"." + body
    expected = hmac.new(SECRET, signed, hashlib.sha256).hexdigest()
    same = hmac.compare_digest(expected.encode(), sent.get("v1", "").encode())
    return same and abs(time.time() - int(sent["t"])) < 300


class Receiver(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        genuine = is_genuine(body, self.headers.get("OpenAnnotate-Signature", ""))
        self.send_response(204 if genuine else 401)
        self.end_headers()
        if genuine:
            message = json.loads(body)
            if message["id"] not in seen:
                seen.add(message["id"])
                print(message["event"], message["payload"], flush=True)


HTTPServer(("127.0.0.1", 9000), Receiver).serve_forever()
```

- Answer with a status from 200 to 299 within 15 seconds, and do long work afterwards. A redirect
  counts as a failure.
- What fails is tried again nine times over about 23 hours, then given up. The page of the webhook
  shows every delivery of the last 30 days with the answer, and sends one again when you ask.
- The same event can arrive twice, and events can arrive in another order than they happened. Skip
  an `id` that you have seen.
- While a webhook is off, new events are not kept for it.
- With `OA_ALLOW_PRIVATE_URLS=false` the server does not send to addresses inside your network.

## The command and agents

The package also brings the command `openannotate`: `openannotate login http://localhost:8080`, then
`openannotate label mails.jsonl --choose Billing,Delivery` makes a project from a file and prints
where to label. `openannotate mcp` lets AI agents look at projects, suggest labels and export, over
the Model Context Protocol. What an agent labels is always a suggestion, never the work of a person.
Both are described in [the README of the package](../packages/sdk-python/README.md#agents).
