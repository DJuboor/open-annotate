# OpenAnnotate

[![CI](https://github.com/DJuboor/open-annotate/actions/workflows/ci.yml/badge.svg)](https://github.com/DJuboor/open-annotate/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-2563EB.svg)](LICENSE)

**Open-source data labeling that you host yourself**: images, video, medical scans, time series,
robot episodes, text, chats and agent runs, audio, documents and point clouds. Review, agreement,
single sign-on and the audit log are included, because there is no other edition.

**[Open the demo](https://openannotate.org/demo)**: the whole app with an invented team at work. It
runs in your browser, without an account.

![A map of 1,050 aerial photos on which similar ones lie together. Eight groups that need somebody to decide are listed beside it, the first asks: freeway or overpass?](docs/images/map.webp)

---

## 🚀 Quick start

With Docker:

```bash
curl -LO https://github.com/DJuboor/open-annotate/releases/latest/download/compose.yaml
docker compose up --detach --wait
```

In the PowerShell of Windows, write `curl.exe` instead of `curl`.

Or with Python 3.12 or newer on a Mac or on Linux, without a database to set up:

```bash
pip install openannotate-server
openannotate-server
```

Open http://localhost:8080, create the first account, and start with an example project or your
own files. It also runs in [a Space of Hugging Face](infrastructure/spaces/README.md), on
Kubernetes and on AWS: [all ways to run it](infrastructure/README.md).

---

## 🔍 What sets it apart

- **It shows where people disagree.** Similar items lie together on a map, recordings also by voice,
  by words and by sound, and mistakes come in groups: "Dense housing or medium housing?" You settle a
  whole group at once ([how](docs/projects.md#what-needs-checking)).
- **One label finds the others.** Mark one car and press a key, and a model in your browser outlines
  the rest, in a photo, a video or a drone's picture of a whole city. In an ECG one heartbeat finds
  the others like it ([how good that is](docs/models.md#find-the-rest)).
- **What you draw in a video follows its object by itself**, several at once, in your browser and
  without another server. You only correct it ([how](docs/labeling/video.md#what-you-draw-is-followed)).
- **Say what to look for, then check what was found.** Type "traffic cone" for photos or "drug" for
  texts, see what a model marks in 50 of them, and let it go through the whole project. What it found
  in pictures comes up on one page, object by object, the least sure first
  ([how](docs/models.md#try-which-words-a-model-understands)).
- **Models label first, on your own machines.** `just up --models` starts some that find objects and
  names by words, write down who says what with the time of each word, and outline what you click.
  More are a setting away: organs in CT and MR, scanned pages with their tables and formulas, the
  calls of 11,709 kinds of animals. Heartbeats are found without any of them
  ([which, and how good they are](docs/models.md#which-model-for-what)).
- **Agreement as a paper needs it**: beyond chance, for everything people mark, with the range it may
  lie in, and all of it in one file ([how](docs/projects.md#where-people-disagree)).
- **It stays fast.** On one laptop, 500 simulated people worked in a project of a million images. 99
  of 100 saves took 17 ms or less, and the next image came within 19 ms
  ([load test](bench/README.md#load-test)).
- **Labels come out as they went in.** Public benchmarks were imported, exported and scored with
  the tool that belongs to each ([how to repeat it](bench/README.md#round-trips)):

| Benchmark | Labels | Result |
|---|---|---|
| **COCO** val2017 | 36,781 boxes and outlines | AP 1.000 |
| **DocLayNet** test | 66,531 parts of 4,999 pages | mAP 1.000 |
| **Few-NERD** validation | 48,770 names in 18,824 sentences | F1 1.000 |
| **AMI**, **VoxConverse** | Who speaks when in 618 recordings | 0.0% errors (DER) |
| **MIT-BIH Arrhythmia**, all 48 ECGs | 109,966 heartbeats | All at the same sample with the same kind |
| **KABR**, one day | 74,369 boxes of 92 animals in video | HOTA 100 |
| **Medical Segmentation Decathlon**, hippocampus | Expert masks on 260 MR scans | Dice 1.000 |

---

## 🏷️ What you can label

![The video editor: cars and people followed through a street scene, with a timeline of their tracks below](docs/images/label-video.webp)

| Data | Labels |
|---|---|
| **Images** | Boxes (also rotated), polygons, lines, keypoints, masks, outlines from a click. Mosaics from drones and slides of a microscope with billions of pixels, like a map, measured in meters or micrometers |
| **Video** | The same shapes as tracks that follow their object by themselves, moments in time, and clips compared side by side |
| **Text** | Spans, relations between them, and which mentions are the same thing |
| **Chats and agent runs** | Ratings, preferences and rankings, for the whole run or for each step, and marked passages. A rubric for each prompt: people or a model write what a good answer has to do, and others grade by it. Responses can be videos |
| **Conversations with models** | People write, one or more models answer, and people say which answer is better or write one. Out come pairs and conversations to train on |
| **Audio** | Segments with speakers, transcripts and the time of each word, with a wave for each microphone. Sentences, words and sounds below each other with pitch and formants, for linguists. Boxes in time and frequency, for birds, bats and whales |
| **Time series** | Stretches and moments on all channels or some, for sensors, ECGs and nights of sleep, with the filters and scales that your field uses. Mark one, and everything that looks like it is found |
| **Robot episodes** | Cameras and joints side by side, cut into named steps, and whether it worked. LeRobot datasets go in and come back with your labels |
| **Documents** | Boxes, polygons and lines on PDF pages and scans, tables with their rows, columns and merged cells, and whole pages as Markdown |
| **Point clouds** | Cuboids, in one scan or followed through a drive, with the pictures of its cameras beside it. nuScenes goes in and out |
| **Medical images** | Organs and lesions through the slices of CT and MR, filled in between those you draw, with sizes in millimeters, and several scans of a patient side by side. X-ray, mammography, ultrasound |

Questions with fixed or free answers work on all of them. How to do it fast, with every key:
[Labeling](docs/labeling.md).

<details>
<summary>An agent run judged step by step, and the same work on a phone</summary>

![A step of an agent marked as a wrong conclusion, with what it should have done instead](docs/images/label-agent.webp)

![Three phone screens: the work that is waiting, a recording with what each person says, and two answers to compare](docs/images/phones.webp)

</details>

---

## ✨ What is included

| | |
|---|---|
| **Quality** | Several labels per item, review, agreement, gold tasks with known answers, blind work ([Projects](docs/projects.md)) |
| **Learning** | Each project learns to answer its questions while people label, without a key or a graphics card, and shows how often it is right ([Models](docs/models.md)) |
| **Models** | Suggestions from a small model in the app that knows 365 everyday things, from the included model server, or from your own, compared with what people say ([Models](docs/models.md)) |
| **Training** | One click makes a detector from your boxes and outlines, on your own machine: it labels the rest, answers your programs, and is yours to download ([Models](docs/models.md#train-a-model-on-your-labels)) |
| **Which model is better** | People compare your models blind while they talk with them, and you see which one they prefer and how sure that is ([Projects](docs/projects.md#conversations-with-models)) |
| **First pass** | A model finishes the answers it is sure of, but only after it was measured against people on your data |
| **Data** | Folders, tables, buckets, the Hugging Face Hub, agent traces; search by meaning; 63 formats ([Data](docs/data.md)) |
| **Moving in** | Label Studio, CVAT, Labelbox, SageMaker Ground Truth, Argilla, Roboflow, doccano, Prodigy, LabelMe, VIA, ELAN, Praat, Raven, COCO, YOLO, VOC, masks, tables, a folder for each class ([Moving](docs/moving.md)) |
| **Organization** | Roles, OpenID Connect and SAML, second factor, audit log ([Administration](docs/administration.md)) |
| **Automation** | REST API, webhooks, Python SDK, command line, MCP server for agents ([API](docs/api.md)) |

---

## 📊 Compared with others

How much each tool has in the edition with that price:

| Tool | Ten people for a year | What you can label, of 12 | Models that do part of it, of 6 | Quality, of 5 | For a company, of 5 |
|---|---|---|---|---|---|
| **OpenAnnotate** | $0 | 12 | 6 | 5 | 5 |
| Label Studio | [$0](https://humansignal.com/platform/starter-cloud/) | 6, 1 in part, 4 cost extra | 3, 3 in part | 0, 1 in part, 3 cost extra | 3, 2 cost extra |
| CVAT | [$0](https://www.cvat.ai/pricing/cvat-online) | 4, 2 in part | 2, 1 cost extra | 1, 2 in part | 2, 2 in part, 1 cost extra |
| Encord | [On request](https://encord.com/pricing/) | 7, 2 in part, 2 cost extra | 3, 2 in part | 5 | 0, 4 cost extra |
| Roboflow | [$0](https://roboflow.com/pricing) | 1, 4 in part | 6 | 2, 1 cost extra | 0, 1 in part, 4 cost extra |
| Prodigy | [$2,450](https://prodi.gy/buy) | 4, 3 in part | 4, 1 in part | 2, 1 in part | 3, 1 in part |
| Argilla | [$0](https://docs.argilla.io/latest/getting_started/faq/) | 2, 4 in part | 1 | 0, 2 in part | 3 |
| doccano | [$0](https://github.com/doccano/doccano#readme) | 2, 1 in part | 1 | 0, 2 in part | 3 |

<details>
<summary>All of it, feature by feature</summary>

|  | **OpenAnnotate** | Label Studio | CVAT | Encord | Roboflow | Prodigy | Argilla | doccano |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| **What you can label** |  |  |  |  |  |  |  |  |
| Images | ● | ● | ● | ● | ● | ● | ◐ | ● |
| Very large images | ● | – | – | ◐ | ◐ | ? | ? | ? |
| Video, with tracks | ● | ● | ● | ● | ◐ | ◐ | ◐ | – |
| Text | ● | ● | – | ● | ◐ | ● | ● | ● |
| Chats and answers of models | ● | ● | – | ● | – | ◐ | ● | – |
| Live conversations with your models | ● | ○ | – | ? | – | ◐ | – | – |
| Agent runs, step by step | ● | ○ | – | ◐ | – | – | ? | – |
| Audio | ● | ● | ● | ● | – | ● | ◐ | ◐ |
| Pages of documents | ● | ◐ | ◐ | ● | ◐ | ● | ? | – |
| Point clouds | ● | ○ | ● | ○ | – | – | ◐ | – |
| DICOM and NIfTI | ● | ○ | ◐ | ○ | – | – | ? | – |
| Time series | ● | ● | – | ● | – | – | ? | – |
| **Models that do part of it** |  |  |  |  |  |  |  |  |
| A click outlines an object | ● | ● | ● | ● | ● | ◐ | ? | ? |
| All objects of a kind at once | ● | ● | ○ | ● | ● | ? | ? | ? |
| It learns while you label | ● | ◐ | ? | ? | ● | ● | – | ? |
| Trains a model on your labels | ● | ◐ | ? | ◐ | ● | ● | – | ? |
| You can take that model with you | ● | ◐ | ? | ◐ | ● | ● | – | ? |
| Suggestions from your own model | ● | ● | ● | ● | ● | ● | ● | ● |
| **Quality** |  |  |  |  |  |  |  |  |
| Several people per item, and how much they agree | ● | ◐ | ◐ | ● | – | ● | ◐ | ◐ |
| A reviewer accepts or sends back | ● | ○ | ● | ● | ○ | ◐ | ? | ◐ |
| Hidden tasks with known answers | ● | ○ | ◐ | ● | ? | ? | ? | ? |
| A map of the whole dataset | ● | ? | ? | ● | ● | ? | ? | ? |
| Search by describing it | ● | ○ | ? | ● | ● | ● | ◐ | ? |
| **For a company** |  |  |  |  |  |  |  |  |
| Single sign-on | ● | ○ | ○ | ○ | ○ | ● | ● | ● |
| Audit log | ● | ○ | ◐ | ○ | ○ | ? | ? | ? |
| Runs on your own servers | ● | ● | ● | ○ | ○ | ● | ● | ● |
| Runs without internet access | ● | ● | ◐ | ○ | ○ | ● | ? | ? |
| Open source | ● | ● | ● | – | ◐ | ◐ | ● | ● |
| **Services** |  |  |  |  |  |  |  |  |
| Hosted for you | – | ○ | ● | ● | ● | – | ◐ | ? |
| People who label, for hire | – | ○ | ○ | ○ | ○ | ? | ◐ | ? |

● included, ◐ in part, ○ only in an edition that costs more, – not there, ? nothing found

</details>

Read on their own pages on December 27 to 29, 2026, with [the page behind each
mark](services/web/src/site/tools.ts). Check before you decide. OpenAnnotate is new, and it is
software: you run it, and your own people label. Hosting, support contracts and people for hire are
services that some of the companies above sell.

---

## 🏗️ Architecture

```mermaid
graph LR
    Browser --> App[App: API and web app]
    Scripts[SDK, command line, agents] --> App
    App --> DB[(Postgres)]
    Worker --> DB
    App --> Files[Folder or bucket]
    Worker --> Files
    App -.-> Models[Model server, optional]
    Worker -.-> Models
```

One container image, and Postgres is the only other thing it needs: it is the database, the job
queue and the vector index.

<details>
<summary>Project structure</summary>

```
services/api/          Server: API, worker, command line. Serves the built web app
services/web/          Web app (React)
services/ml/           Optional model server: segmentation, detection, embeddings, speech, OCR
packages/sdk-python/   Python SDK, command line and MCP server
infrastructure/        Helm, Terraform for AWS, offline installation, cost
bench/                 What we measure: round trips of public benchmarks, load, maps, models
docs/                  User documentation
```

</details>

---

## 🚢 Running it for real

| You have | Use | Machines per month | People at once |
|---|---|---:|---:|
| One server | [`compose.yaml`](infrastructure/README.md#one-machine) | about $43 | about 60 |
| An AWS account | [Terraform](infrastructure/terraform/README.md): ECS, RDS, S3 | $158, $607 or $2,038 | about 130, 530 or 1,600 |
| Kubernetes | [The Helm chart](infrastructure/helm/README.md) | | |
| No internet | [Offline installation](infrastructure/offline.md) | | |

Public prices of December 2026 in us-east-1, with the storage and downloads assumed in
[Cost](infrastructure/cost/README.md). `just cost` calculates them again with yours. A GPU for the
model server adds about $596.

How many people a size carries is estimated from the [load test](bench/README.md#load-test). Nothing
was measured on AWS.

---

## 🛠️ Development

```bash
just setup    # install everything
just dev      # live reload on http://localhost:5173
just test     # the gate: lint, types and tests
just format
```

`just` lists the rest. [Contributing](CONTRIBUTING.md) says what a change needs.

---

## 🔗 Related

- [Documentation](docs/README.md), beginning with [Getting started](docs/getting-started.md)
- [Bring projects over](docs/moving.md) from Label Studio, CVAT, Argilla, doccano, Prodigy and others
- [Questions and bugs](https://github.com/DJuboor/open-annotate/issues)
- [Python SDK](packages/sdk-python/README.md) and [model server](services/ml/README.md)
- [Changelog](CHANGELOG.md) and [security](SECURITY.md)
- License: [Apache-2.0](LICENSE). The files of the example projects keep their own open licenses,
  which the `sample.yaml` beside them names. What an installation contains of others is listed at
  `/licenses.txt`
