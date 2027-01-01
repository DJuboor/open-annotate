# OpenAnnotate model server

Suggests labels for OpenAnnotate: masks from a click, boxes from class names, objects followed
through videos, names in texts, speech as text, text in pictures, and vectors for search. It also trains detectors
on the labels of a project. It is optional, and it is the example to copy when you connect your own
model.

It answers the requests described in [`openannotate_ml/protocol.py`](openannotate_ml/protocol.py):
`GET /capabilities`, `POST /predict` and `POST /embed`, and those for [training](#training).
`GET /healthz` says that it runs, on which device, and how much of the models is downloaded.

## Run it

`just up --models` at the top of the repository starts it with OpenAnnotate and connects it. By hand,
you need [uv](https://docs.astral.sh/uv/), and `ffmpeg` with `ffprobe` for video and sound.

```bash
cd services/ml
uv sync --extra cpu             # with an NVIDIA GPU on Linux: --extra cuda
uv run --no-sync openannotate-ml download          # about 5.9 GB; without it, the server downloads them when it starts
OA_ML_ALLOWED_HOSTS=localhost uv run --no-sync openannotate-ml serve    # http://127.0.0.1:8090
```

On a Mac, `--extra cpu` includes the GPU. The server uses a GPU when there is one.

`OA_ML_ALLOWED_HOSTS` names the hosts on private addresses that files come from: the one in
OpenAnnotate's address, or your own storage. Files on public addresses are always fetched.

With Docker (add `--gpus all` for the CUDA image):

```bash
docker build -t openannotate-ml services/ml                                # CPU
docker build -t openannotate-ml:cuda --build-arg DEVICE=cuda services/ml   # NVIDIA GPU
docker run -p 8090:8090 -v models:/models -e OA_ML_KEY=choose-one \
    -e OA_ML_ALLOWED_HOSTS=files.example.com openannotate-ml
```

Then connect it in OpenAnnotate with its address and key.

## Models

All are Apache-2.0 or MIT, so you may use them commercially. `models.yaml` pins the exact files.

| Setting | Model | License | Size | Does |
|---|---|---|---|---|
| `OA_ML_SEGMENT` | **sam2.1-hiera-tiny** | Apache-2.0 | 156 MB | `segment` and `track`: masks and polygons from points or a box, followed through a video |
| | sam2.1-hiera-base-plus | Apache-2.0 | 324 MB | |
| | sam2.1-hiera-large | Apache-2.0 | 898 MB | |
| `OA_ML_DETECT` | **llmdet-tiny** | Apache-2.0 | 692 MB | `detect`: boxes from class names, masks and polygons with the model above |
| | llmdet-large | Apache-2.0 | 1.4 GB | |
| | mm-grounding-dino-tiny | Apache-2.0 | 692 MB | |
| `OA_ML_PHRASES` | **off** | | | |
| | falcon-perception | Apache-2.0 | 2.5 GB | `detect` for names of three words or more, see [Sentences](#sentences) |
| `OA_ML_EMBED` | **siglip2-base-patch16-224** | Apache-2.0 | 1.5 GB | `embed`: 768 numbers for an image or a text |
| `OA_ML_TRANSCRIBE` | **whisper-small** | Apache-2.0 | 972 MB | `transcribe`: speech of any length, with the time of each word. Says which language it is |
| | whisper-large-v3-turbo | MIT | 1.6 GB | |
| `OA_ML_VERBATIM` | **cohere-transcribe-2.0-nano** | Apache-2.0 | 916 MB | Takes over in [its languages](#speech), word for word |
| | cohere-transcribe-2.0 | Apache-2.0 | 4.3 GB | |
| `OA_ML_TURNS`, `OA_ML_VOICES` | **pyannote-segmentation-3.0**, **redimnet2-b3** | MIT | 26 MB | Tell apart who speaks. Without one of them, a transcript has no voices |
| `OA_ML_OCR` | **pp-ocr** | Apache-2.0 | installed | `ocr`: text in images and PDF pages |
| `OA_ML_LAYOUT` | **pp-doclayout-v4** | Apache-2.0 | 138 MB | `layout`: the blocks of a page and the order in which they are read |
| `OA_ML_READ` | paddleocr-vl-1.8 | Apache-2.0 | 1.9 GB | `read`: tables with their rows, columns and cells or as HTML, formulas as LaTeX, and text in blocks. Off unless you choose it: see [Reading pages](#reading-pages) |
| `OA_ML_NAMES` | **gliner2.5-multi** | Apache-2.0 | 1.2 GB | `detect` in texts and chats: names by the names and descriptions of classes |
| `OA_ML_HEAR` | pe-a-frame-base | Apache-2.0 | 2.2 GB | `detect` in recordings: sounds by any words, with start and end |
| `OA_ML_ANIMALS` | birdnet-v3.0 | Apache-2.0 | 80 MB | `detect` in recordings: 11,709 animals by their names |
| `OA_ML_TRAIN` | **rf-detr-nano** | Apache-2.0 | 122 MB | `/train`: what a detector of your own starts from |
| `OA_ML_TRAIN_OUTLINES` | **rf-detr-seg-nano** | Apache-2.0 | 134 MB | The same for labels with outlines |

**Bold** is the default. Set a role to another name, or to `off`. The two that find sounds are off
until you name them, because few projects need them.

LLMDet tiny is the default because it leaves people the least to do of the models that answer in about
a second on a Mac. It has the size and speed of MM Grounding DINO tiny, the default before. On 100
pictures with 602 objects of COCO and LVIS, asked for 4 to 10 names each, at confidence 0.3:

| | Found | Right | Work left | For rarer things (LVIS) | Seconds on a busy M1 Max |
|---|---|---|---|---|---|
| LLMDet large | 72% | 67% | **41** | **55** | 4.2 |
| **LLMDet tiny** | 70% | 65% | 44 | 63 | 1.1 |
| MM Grounding DINO tiny | 63% | 68% | 48 | 74 | 1.4 |
| Falcon Perception | 66% | 74% | 45 | 62 | 3.0 |

Work left is what is to draw, to correct and to remove, where 100 is drawing everything by hand.
Correcting a box counts as half of drawing one, removing one as a fifth. With other pictures, LLMDet
tiny could leave between 9 less and 2 more than MM Grounding DINO tiny, and LLMDet large between 7 less
and as much as LLMDet tiny. The large one took up to 14 GB of memory on that Mac. Choose it with
`OA_ML_DETECT=llmdet-large` if you have a card for it.

[Find the rest](../../docs/models.md#find-the-rest) was as good with both tiny models: with the name of
the class, 67% and 66% of 218 others were found and 65% were right.

### Sentences

With `OA_ML_PHRASES=falcon-perception`, `detect` gives every name of three words or more to
[Falcon Perception](https://huggingface.co/tiiuae/Falcon-Perception), and the others to the detector.
Both can answer one request, and each label says in `model` who found it. `sentences` in
`/capabilities` names the model. Without the setting nothing changes. The network is in
[`falcon.py`](openannotate_ml/falcon.py), written for this server, so no code comes with the weights.

Three words, because the detector is better at shorter names. Work left on the 100 pictures above, at
confidence 0.3:

| | LLMDet tiny | Falcon Perception | Difference, with other pictures |
|---|---|---|---|
| Names of one word, 461 objects | 43 | 42 | 8 less to 6 more |
| Names of two words, 141 objects | 47 | 56 | 1 to 15 more |

And on 265 phrases about 232 pictures, 132 from [PBench](https://huggingface.co/datasets/tiiuae/PBench),
66 from [RefCOCO](https://github.com/lichengunc/refer), and 67 about something that is not there, which
we put together and checked by eye. In brackets the range with other pictures, in 95 of 100 cases:

| | Limit | All right | Found | Wrong boxes for each phrase | Right that it is not there |
|---|---|---|---|---|---|
| Falcon Perception | 0.3 | 66% (60-72) | 84% (79-89) | 0.5 (0.3-0.7) | 75% (63-85) |
| LLMDet tiny | 0.3 | 11% (7-15) | 36% (28-46) | 1.3 (1.2-1.4) | 3% (0-8) |
| LLMDet tiny, its best limit | 0.6 | 31% (26-36) | 7% (5-11) | 0.1 (0.1-0.1) | 87% (78-94) |

- PBench comes from the makers of Falcon Perception. There it got 64% all right, and 61% in RefCOCO.
- LLMDet large was not measured with phrases.
- The confidence is how sure the model is that there is any such thing. It claims too much: it was
  right most often when it had to be at least 0.7 to 0.8 sure. So the server raises its number to the
  power of 3.4, which makes 0.7 the usual 0.3. The limit was chosen on the same phrases.
- Asking the detector first whether the main noun is there made 1.5 more of 100 phrases right (0.4 to
  3.1), at the best of five limits, and takes another look at the picture. So it is not done.

On an Apple M1 Max that was busy with other work, half of the pictures took less than 3.8 seconds with
one or two phrases. Looking at the picture is most of it. After that, each further object takes 0.1
seconds with 1 and with 5 sentences at once, and 0.2 with 20. The model took 3.3 GB of memory by itself, and the
server 9.5 GB with the detector and the outlines loaded. The same picture with other sentences is not
looked at again. We have not tried it on an NVIDIA card.

### Earlier measurements

A comparison on 60 random COCO val2017 images, with all 80 class names:

| | mAP | AP50 | Recall at confidence 0.3 |
|---|---|---|---|
| MM Grounding DINO tiny | **0.640** | 0.777 | **0.63** |
| OWLv2 base ensemble | 0.621 | **0.790** | 0.40 |
| Grounding DINO tiny | 0.563 | 0.698 | **0.63** |

Seconds per request on an Apple M1 Max that was busy with other work, once the model is loaded:

| | CPU | Mac GPU |
|---|---|---|
| segment, first click on an image (includes loading) | 1.4 | 0.7 |
| segment, every further click | 0.04 | 0.02 |
| detect, boxes | 1.5 | 0.4 |
| detect, polygons of 29 objects | 2.1 | 0.8 |
| track, per frame | 1.1 | 0.6 |
| detect, a page of text with 360 words | 0.5 to 2.2 | 0.3 |
| transcribe, 95 seconds of speech (includes loading) | 18 | 10 |

### Names in texts

GLiNER2.5 runs with the package of its authors, [gliner2](https://github.com/fastino-ai/GLiNER2)
(Apache-2.0): what it has on top of the encoder is 4,000 lines, and it brings nothing else along. No
code comes with the weights. Here is what it was asked, on up to 500 texts of each public set, at the
usual limit of 30%, as F1 for exactly the same names:

| | Names | With a description | With other words | With both |
|---|---|---|---|---|
| CrossNER politics, English | 60 (58 to 63) | **64** (62 to 67) | 58 | 60 |
| CrossNER science, English | 58 (55 to 61) | **62** (59 to 65) | 53 | 56 |
| BC5CDR, drugs and diseases | 63 (61 to 64) | **63** (61 to 65) | | |
| GermEval 2014, German | 47 (43 to 51) | **48** (43 to 52) | 35 | 39 |
| WNUT-17, posts in English | 33 (29 to 36) | **38** (34 to 42) | 30 | 36 |
| MultiCoNER, Chinese | 29 (26 to 32) | **32** (29 to 36) | 29 | 31 |
| Thai NER | | 38 (34 to 41) | | |

So each request has the name and the description. Other words are asked one after the other, next to
the names of the other classes, and find the same and more that is wrong. With a limit for each set
that was chosen on other texts, they did about as well as the description. Names in Chinese and Japanese
can begin at any letter. Thai is read by its phrases between spaces: letter by letter, the F1 was 14.
[What that means for the work](../../docs/models.md#mark-names-in-texts-before-anybody-reads-them).

In a minute, the same busy Mac read about 430 paragraphs of 40 words or 115 abstracts of 180 words with its
GPU, and 300 and 75 to 150 without it. 200,000 characters in one text took 28 seconds and two minutes.
The server had 2.2 GB in memory.

`python tests/real.py --help` measures your own files on your own machine and draws the answers.

## Reading pages

`layout` finds the blocks of a page with their order, and takes the text from the file where a PDF
has it. That runs on a processor, in 1.5 to 2 seconds a page. Tables, formulas and scans need `read`:

- **On a Mac, or on the card of this server:** `OA_ML_READ=paddleocr-vl-1.8`. It uses about 3.3 GB of
  memory.
- **On a server of its own with vLLM**, which reads many blocks at once. Name its address in
  `OA_ML_READER_URL`. The `reader` in `compose.yaml` is such a server, and `.env.example` shows how to
  start it. This was tried against a stand-in and not on an NVIDIA card yet.

Without either, text recognition reads the blocks that hold only text, and tables and formulas stay
empty. The editor still proposes the rows and columns of a table from the words of the page.

We read 50 pages with the two best open models under a license that lets you use them: 20 from PDFs
whose text is known, 15 old scans, 10 with tables, and 5 in Arabic, Greek, Hebrew, Hindi and Russian.
On an Apple M1 Max that did other work as well:

| | PP-DocLayoutV4 and **PaddleOCR-VL-1.8** | MinerU2.5-Pro |
|---|---|---|
| Letters wrong, of 100: pages from PDFs | 0.02 | 0.05 |
| Old scans | 1.65 | 1.61 |
| Arabic, Greek, Hebrew, Hindi, Russian | **8**, 100, **9**, **8**, **3** | 21, **5**, 95, 28, 4 |
| Blocks after the right one, of 100 | **97** | 92 |
| Cells of tables right, of 100 | 99, but one of 10 tables was not found | 99, and a third of that one |
| Minutes for the 50 pages | **11** | 22 |

The numbers for scans are upper limits: some of what differs is how the people who typed the true text
wrote a word. 100 for Greek means that the layout found no text on a page with a poem. One PDF was left
out, because the text in the file itself is garbled; both models read what is printed.

A model writes what is in a table, and not where. The server finds its lines by looking for the text of
each cell among the words of the page: those of the file, or on a scan those that text recognition
sees. On 200 tables of 200 open articles in [PubTables-1M](https://huggingface.co/datasets/bsmock/pubtables-1m),
none of them used to develop this, with the box around the table given. In brackets is the range in
which 95 of 100 such samples would lie. The articles are public, so the model may have learned from
some of them:

| | Proposal in the browser, without a model | PaddleOCR-VL-1.8, pages as PDF | The same pages as pictures |
|---|---|---|---|
| Tables that need no correction | 127 (113 to 140) | **150** (138 to 161) | **148** (135 to 160) |
| The same, with all headers right too | 120 | **136** | **134** |
| Corrections in the others, median | 6 | 4 | 4 |
| Rows, columns and merged cells, 1 is right (GriTS) | 0.949 (0.935 to 0.963) | **0.979** (0.968 to 0.989) | **0.979** (0.968 to 0.989) |
| The same with the texts | 0.947 (0.932 to 0.962) | **0.976** (0.965 to 0.985) | 0.955 (0.943 to 0.966) |
| The same with the places on the page | 0.817 (0.793 to 0.839) | **0.852** (0.831 to 0.869) | **0.853** (0.834 to 0.871) |

In 33 tables only the model was right, and in 10 only the proposal. To take the proposal wherever both
have the same number of rows and columns makes it worse, so the model decides, and Undo brings the
proposal back. A table takes 9 seconds on a busy Apple M1 Max (median, one in ten over 31), and on a
scan 6 more for its words.

In a PDF, cells say what the file says, as a model misreads some letters. Where the file holds other
signs than it shows, such as 20.25 for -0.25, or its words in another order, they say what the model
read. That was so in 261 of 15,547 cells. The true texts come from the same files, mistakes included, so
it counts against the model.

## Speech

Each word has its time, and how sure the model is. Words become segments that end where somebody
pauses for half a second or somebody else speaks. A segment reaches up to 0.3 seconds past its words
while the voice is still heard, so that no sound is cut off.

- **A microphone for each person**: when the channels of a recording differ, each is heard by itself,
  and what one microphone picks up of somebody else is left out.
- **One microphone for all**: every voice gets a number. Where a label schema has speakers that only
  tell people apart, they become Speaker 1, Speaker 2 and so on. Otherwise a person says who is who.
- **Which model**: Whisper says which language it is. Cohere Transcribe writes down Arabic, Chinese,
  Dutch, English, French, German, Greek, Italian, Japanese, Korean, Polish, Portuguese, Spanish and
  Vietnamese, with "uh" and half words, and Whisper everything else. Names and terms to look out for
  (`prompt.text`) go to Whisper, because Cohere Transcribe takes none.

Of 100 words, this many are wrong, missing or too much (WER), on recordings with a license that allows
it (CC BY 4.0). For Japanese it is signs:

| | whisper-small | cohere-transcribe-2.0-nano | cohere-transcribe-2.0 |
|---|---|---|---|
| Read sentences, English (FLEURS) | 7.5 | 5.5 | **4.6** |
| Read sentences, German (FLEURS) | 11.0 | 5.5 | **5.0** |
| Read sentences, Japanese (FLEURS) | 14.1 | 5.0 | **3.2** |
| Doctor's calls, a channel each, word for word (PriMock57) | 21.1 | 9.6 | **8.6** |
| Meetings, one microphone, word for word (AMI) | 27.0 | 23.7 | **17.5** |
| Nine of ten words begin within | 360 ms | 50 ms | 40 ms |
| Minutes for an hour of a long recording, Apple M1 Max | 5.9 to 7.7 | **2.4 to 2.9** | 3.1 to 3.5 |
| Memory | 2.6 GB | 1.8 GB | 5.7 GB |

The calls were measured one channel at a time. Through the server, which silences a channel where only
the other person is heard, nano has 10.7 there: it loses a few quiet words.

The nano model is the default, because everybody downloads it. Set
`OA_ML_VERBATIM=cohere-transcribe-2.0` where there are 6 GB of memory for it, above all for meetings.
Whisper stays for the other languages: of 100 words of Swedish it wrote 27 wrong.

Hesitations count in the row for calls: people wrote down 189 times "uh", "um" or "hmm". Cohere
nano wrote 202, the larger one 207, and Whisper small one.

Who speaks when, as DER: the share of speech that is missed, added, or given to the wrong person,
without tolerance at the edges and with everybody who speaks at once.

| | DER |
|---|---|
| Three meetings of AMI, four people, one microphone | 20.1% |
| One of them, with the headset of each person as a channel | 20.6%, of which the wrong person 1.4% |
| 10 recordings of VoxConverse: talk shows, debates, news | 15.0% |
| Two of the meetings, in the segments that people get, which end with the words | 25.0%, of which the wrong person 2.6% |

Most of what is wrong in meetings is missed: people who speak at the same time, and a short "yeah". It
heard five people in each where four spoke, and where eleven people spoke, 8 both times, with 25% and
32% wrong. So people should check who speaks before such labels train a model. The rules were set with 11
other recordings of VoxConverse (9.5%), and the one for headsets on the meeting above.

pyannote community-1 may be better and asks for a form on Hugging Face, so it is not among the models
here. You can [connect it as a model of your own](#connect-your-own-model): answer `transcribe` with
segments whose `data.voice` is the number of the person.

## Training

| Request | Does |
|---|---|
| `POST /train` | Starts a training and answers at once. Takes an id, a name, the classes, and the examples: the address of each picture, what is in it, and whether it is only for checking |
| `GET /train/{id}` | How far it is, how good it is so far, how long it still takes, or why it failed |
| `POST /train/{id}/stop` | Ends it, and keeps the best state so far |
| `POST /models/{id}/find` | Finds objects in the picture that is sent |
| `GET /models/{id}/file` | The model as a ZIP: ONNX, classes, and a program that runs it |
| `DELETE /models/{id}` | Removes a model, or gives up its training |

A trained model is one more model in `/capabilities`, with its own classes, and `/predict` takes its
id as `model`.

- A training is a process of its own with a low priority, so suggestions go on. One learns at a
  time, and the next ones wait.
- It looks at every picture many times, cut, mirrored and lit another way. Every now and then it
  answers the pictures for checking. The best state is kept, and it ends when that has not become
  better for a while.
- When memory runs short, it learns from fewer pictures at once.
- 100, 300 and 1,000 document pages took 7, 9 and 18 minutes on an Apple M1 Max. Boxes for a photo
  took about a second meanwhile. [What the models were
  worth](../../docs/models.md#train-a-model-on-your-labels).
- After a restart of the server, a training that was not finished begins again.
- The pictures are kept only while it trains. Models are in `trained` in the models folder.

## Settings

| Variable | Default | |
|---|---|---|
| `OA_ML_KEY` | none | Requests need `Authorization: Bearer <key>`. Set it whenever others can reach the server. |
| `OA_ML_ALLOWED_HOSTS` | none | Hosts on private addresses to fetch files from as well, separated by commas. `*.example.com` works. |
| `OA_ML_OFFLINE` | off | Never download models. Tasks whose model is missing are not offered. |
| `OA_ML_DEVICE` | `auto` | `cpu`, `cuda`, `cuda:1` or `mps` |
| `OA_ML_MODELS_DIR` | `~/.cache/openannotate-ml` | Where models are kept |
| `OA_ML_READER_URL` | none | A server that [reads the blocks of pages](#reading-pages) for this one |

Without internet access: run `openannotate-ml download` elsewhere, copy the models folder, and
set `OA_ML_OFFLINE=1`. `openannotate-ml models` lists everything that can be chosen.

Models load at first use. When memory runs short, the one idle for longest is unloaded.

**People go first.** The models take turns on the device, one computation at a time. Somebody who
clicks waits for the one that is running, and then comes before everything that a run over a project
asked. A long video and a long recording consist of many short computations, so they let clicks through
as well.

**What waits is computed together**: finding by name, preparing pictures for outlines, names in texts,
and the numbers for search. On a card of NVIDIA up to four pictures are looked at at once, and fewer while people
click. That part was not tried on such a card yet. On a Mac one at a time was as fast and took less
memory. [`bench/models.py`](../../bench/README.md#models) measures what your machine does.

## Connect your own model

[`examples/custom_model.py`](examples/custom_model.py) is a complete server in under 50 lines.
Copy it, put your model in `find()`, and say in `capabilities()` what it does.

```bash
OA_ML_ALLOWED_HOSTS=localhost uv run --no-sync uvicorn examples.custom_model:app --port 8091
```

Three rules:

- Coordinates are pixels of the original image, times are milliseconds.
- `class_id` is the id from the request, not the name of the class.
- Raise `HTTPException(422, "what is wrong")` when you cannot answer. People see the text.

Two things are optional. `at_once` in `capabilities()` says how many requests of a run your server
wants at the same time. Without it, it gets 8, and 2 for recordings and documents. `is_run` in a
request says that it belongs to a run, so that you can answer people before it.

In videos, a run asks for `detect` in single frames, with `prompt.frame`, and OpenAnnotate follows
what was found.

A model that also takes `prompt.examples`, boxes around things to find more of, says so with
`by_example`. "Find the rest" in the editor then asks it.

Any language works: only the three requests matter. In Python, `create_app` checks requests and
the key, and `Files` fetches images safely and keeps them.

## SAM 3, if you have its weights

[`examples/sam3.py`](examples/sam3.py) answers with SAM 3 of Meta: it finds things by name and by
example, with outlines, and follows them through videos. The weights come from Meta, under a
license of its own that is not an open-source license. You read and accept it yourself; nothing
here downloads them.

```bash
hf download facebook/sam3 --local-dir sam3     # after you accepted the license on its page
SAM3=sam3 OA_ML_ALLOWED_HOSTS=localhost uv run --no-sync uvicorn examples.sam3:app --port 8092
```

Then connect `http://localhost:8092` as a model. The example is tested with a small model of the
same architecture and random weights, not with the weights of Meta, so we cannot say how good or
how fast it is.

## Organs in CT and MR

[`organs`](organs) is a server of its own around
[TotalSegmentator](https://github.com/wasserthal/TotalSegmentator) (Apache-2.0), because it needs
other packages and several GB of memory for each scan. `just up --organs` starts and connects it. By
hand, for CUDA with `--extra cuda`:

```bash
cd services/ml
uv sync --project organs --no-dev --extra cpu
OA_ML_ALLOWED_HOSTS=localhost uv run --project organs --no-sync uvicorn organs.server:app --port 8093
```

It offers the 29 tasks that need no license of their own, by the names of what they find; where two
find the same, the better one answers. [`organs/tasks.py`](organs/tasks.py) lists them. A scan takes
one look at the usual organs and one for each special task that the classes need. TotalSegmentator
tells its makers about each use by default. This server turns that off.

The settings above count here as well, and `OA_ORGANS_MM`: `1.5` looks closer and is the default on an
NVIDIA card, `3` is the default elsewhere. Models are downloaded at their first use, into
`totalsegmentator` in the models folder. [Minutes, memory and
accuracy](../../docs/models.md#organs-before-anybody-opens-the-scan).

## Outlines in 3D from clicks

A model that says `sessions` in `capabilities()` outlines a lesion on all slices while people click. A
session keeps one scan open: `POST /sessions`, then `/sessions/{id}/marks` with a point, a box, a
stroke or a lasso, which answers with the slices that changed, `/undo`, `/clear`, and `DELETE`.
[`openannotate_ml/sessions.py`](openannotate_ml/sessions.py) does all of that around a class with four
methods. Two examples use it:

| | License of the weights | Needs | Example |
|---|---|---|---|
| **nnInteractive 2.0** | CC BY-NC-SA 4.0: not for commercial work | An NVIDIA card with 10 GB | [`examples/nninteractive.py`](examples/nninteractive.py) |
| **SAM-Med3D turbo** | Apache-2.0 | 402 MB of weights. Runs on a Mac too | [`examples/sam_med3d.py`](examples/sam_med3d.py) |

The first lines of each say what to install and how to start it. Nothing here downloads the weights of
nnInteractive: read its license, start its own server, and the example passes the clicks on. It was
written from the published interface of nnInteractive 2.9 and tried with a stand-in for its server,
not with nnInteractive itself, so we cannot say how good or how fast it is.

## Work on it

```bash
just test-organs    # the server for organs, in its own environment
just test-ml        # from the top of the repository; needs no models and no internet
```
