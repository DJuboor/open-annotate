# Measurements

- [Round trips](#round-trips): do labels come out as they went in?
- [Load test](#load-test): what happens when hundreds of people label at the same time?
- [Maps](#maps): how long does it take to arrange a million items?
- [Models](#models): how much does a model server do in an hour, and how long does a click wait meanwhile?
- [Heartbeats](#heartbeats): how many does the built-in finder find in an ECG?

## Round trips

`round_trips.py` gets the labels of public benchmarks, without their pictures and sounds, reads them as
the import does, writes them as the export does, and scores the result against the original with the
tool that is used for that benchmark. In this folder:

```bash
uv run round_trips.py                 # all of them: about 350 MB to download, then three minutes
uv run round_trips.py coco kabr       # some
```

| Benchmark | Labels | Format | Result | Scored with |
|---|---|---|---|---|
| [COCO](https://cocodataset.org) val2017 | 36,781 boxes and outlines on 5,000 photos | COCO JSON | AP 1.000 | pycocotools |
| [DocLayNet](https://github.com/DS4SD/DocLayNet) test | 66,531 parts of 4,999 pages | COCO JSON | mAP 1.000 | pycocotools |
| [Few-NERD](https://github.com/thunlp/Few-NERD) validation | 48,770 names in 18,824 sentences | CoNLL | F1 1.000 | seqeval, strict |
| [HelpSteer3](https://huggingface.co/datasets/nvidia/HelpSteer3) validation | 1,920 comparisons of two answers | TRL preference | all the same | word by word |
| [AMI](https://github.com/pyannote/AMI-diarization-setup), [VoxConverse](https://github.com/joonson/voxconverse) | who speaks when in 618 recordings | RTTM | DER 0.0% | pyannote.metrics, no tolerance |
| [FLEURS](https://huggingface.co/datasets/google/fleurs) dev | 34,452 transcripts in 102 languages | WebVTT, SRT, TextGrid, NeMo | WER 0.0% | jiwer |
| [AMI](https://groups.inf.ed.ac.uk/ami/corpus) | the time of 978,203 words in 171 meetings, and who says them | CTM, TextGrid, JSON of Whisper | 99.9% the same | word by word |
| [KABR](https://huggingface.co/datasets/imageomics/KABR-mini-scene-raw-videos), one day | 92 animals in the videos of a drone, 74,369 boxes | MOT Challenge | HOTA 100 | TrackEval |
| [MIT-BIH Arrhythmia](https://physionet.org/content/mitdb/1.0.0/) | 109,966 beats in 48 ECGs of half an hour | WFDB | all the same | wfdb, sample by sample |
| [Medical Segmentation Decathlon](http://medicaldecathlon.com), hippocampus | 520 parts of the brain in 260 MR scans, masks by experts | NIfTI | Dice 1.000 in every scan, the same affine | nibabel, voxel by voxel |
| [Boreas](https://www.boreas.utias.utoronto.ca) objects, 50 scans | 2,635 vehicles, cyclists and pedestrians in 3D | KITTI | centers move by 0.01 mm at most | distance |

COCO and DocLayNet are scored both ways: ours against the original, and the original against ours, where a
crowd that lost its mark would count as an object that nobody found.

Why this matters: with 0.7 points of room around every box, which nobody sees, the perfect labels of
DocLayNet score 0.820. That is where people end up who label a page twice (82 to 83 in
[its paper](https://arxiv.org/abs/2206.01062)).

### What does not survive

An export says what its format cannot hold, with the number of labels. In these benchmarks:

- TRL has no ties, so 97 comparisons of HelpSteer3 without a better answer are left out.
- SRT reads `<b>` as bold and has no way to write it. Three texts of FLEURS contain it.
- In AMI, seven times somebody begins a word before the one before it is over. One of the two lost its
  length or became one with the other.
- The boxes of DocLayNet are scaled to US letter, because its file does not say how large the pages were.

In others: CoNLL cannot hold names inside names, CTM has no words without times, Pascal VOC has whole pixels, and YOLO
writes shares of the picture with a few digits. **OpenAnnotate** keeps everything.

## Load test

Fills an empty Postgres with a million images and about ten million labels, then lets hundreds of
invented people take, label and submit work at the same time through the API, as their browsers do.
Afterwards it compares what they were told with what the database holds, so that lost work or a task
handed out twice fails the test.

### Results

With a million images and 10.5 million boxes in the database, 500 people who take 20 seconds for an
image, and 5 managers who look at one page after the other:

| | per second | half within | 99% within |
|---|---:|---:|---:|
| Get the next image | 25 | 11 ms | 19 ms |
| Save | 50 | 8 ms | 17 ms |
| Submit | 25 | 16 ms | 29 ms |
| Page: tasks with a class | 0.3 | 18 ms | 23 ms |
| Page: images from one camera | 0.3 | 13 ms | 19 ms |
| Page: images whose name contains some digits | 0.4 | 137 ms | 143 ms |
| Page: numbers of the project | 0.3 | 55 ms | 281 ms |

Without pauses the same installation took **142 images a second**, as much as 2,800 people send who
take 20 seconds for each. Then the four web processes were busy all the time. Exporting 45,169 images
with 632,366 boxes as COCO took 16 seconds. No work was lost, and no image was handed out twice.

An image with 14 boxes, from the first request until it is submitted, kept a processor busy for 25 ms in
the web processes and 5 to 8 ms in Postgres. [What it costs](../infrastructure/cost/README.md) estimates
from this how many people the sizes on AWS carry.

This was a laptop (Apple M1 Max, 10 processors) in December 2026. It ran the server with four web
processes, Postgres and the invented people, besides the other programs of its owner. So runs differ:
others took 138 to 150 images a second, with 99% of the saves within 15 to 20 ms.

### Run it

It needs a Postgres of its own with pgvector, `max_connections=400`, and about 10 GB of free disk.
Use a machine that does nothing else. In this folder:

```bash
export DATABASE_URL=postgresql://postgres@localhost:5432/bench
uv run --project ../services/api python bench.py fill --items 1000000 --people 500
uv run --project ../services/api python bench.py run --people 500 --processes 4 --clients 4 --seconds 60 --json result.json
```

- `fill` only writes into an empty database, and takes some minutes.
- `--processes` is how many web processes serve the app, `--clients` how many processes play the
  people.
- `run` prints how long each kind of request took, what the server used, and the checks.

## Maps

`map.py` arranges made-up vectors on a map, in groups of very different sizes that partly overlap.
It prints how long that takes, how much memory it needs, and how many of the closest items of an item
are still close to it on the map. It needs no database. In `services/api`:

```bash
uv run python ../../bench/map.py 10000 100000 1000000
```

## Models

`models.py` asks the [model server](../services/ml/README.md) as a run over a project does. Every three
seconds it also clicks on an object in a picture that the server has not seen, as somebody who labels
meanwhile. It needs `ffmpeg`, and no database. Start the model server, and then, in this folder:

```bash
uv run --project ../services/api python models.py --pictures 1000 --speech 60 --pages 200 --json result.json
```

- It uses the pictures, voices and invoices that come with the product, again and again. `--folder`
  takes your own pictures.
- `--server` and `--key` are for a model server elsewhere. It fetches the files from this machine, so
  give `--host` the address at which it reaches it, and name that in `OA_ML_ALLOWED_HOSTS` there.
- `--no-clicks` shows what the machine does when nobody labels.

### Results

On a laptop (Apple M1 Max, 32 GB) with LLMDet tiny, SAM 2.1 tiny, Whisper small and PP-OCR, in January
2027:

| | In an hour | Half of the clicks wait | The longest | Memory |
|---|---:|---:|---:|---:|
| Pictures, boxes of 8 classes | 7,011 | 1.0 s | 1.7 s | 8.5 GB |
| Pictures, outlines of 8 classes | 3,169 | 0.4 s | 1.1 s | 9.8 GB |
| Minutes of speech | 633 | 1.2 s | 5.4 s | 5.2 GB |
| Pages of a PDF | 793 | 0.5 s | 3.2 s | 5.2 GB |

200 pictures each, a recording of an hour, and a document of 200 pages. The last two were measured while
the laptop was very busy with other work, so it does more when it is not. Pictures had 10 objects on
average. The memory is what the GPU held at the end.

A click in a picture that the server has not seen takes two computations. When it runs boxes, each waits
for one picture of the run, which takes half a second there.

We have no numbers of NVIDIA cards yet. If you have one, send us your `result.json` and the name of the
card in an [issue](https://github.com/DJuboor/open-annotate/issues). It has the numbers, the names of the
models and the version of your system, and nothing about your files.

## Heartbeats

`beats.py` lets the heartbeat finder mark the beats of ECGs that experts annotated, and counts as
ANSI/AAMI EC57 has it: a beat is found when a mark is within 150 ms of it, and each mark is for one beat.
Beats of every kind count, from the first second of a record on. Only ventricular flutter is left out
(a part of record 207), in which there are no single beats. Download a database, and then

```bash
uv run --project ../services/api python beats.py ~/Downloads/mitdb
```

| Database | | Beats | Found | Marks that are right | Worst record |
|---|---|---:|---:|---:|---|
| [MIT-BIH Arrhythmia](https://physionet.org/content/mitdb/1.0.0/) | 48 half hours, 360 samples a second | 109,494 | 99.90% | 99.76% | 108: 99.83% and 96.17% |
| [Supraventricular Arrhythmia](https://physionet.org/content/svdb/1.0.0/) | 78 half hours, 128 a second | 184,583 | 99.97% | 99.93% | 887: 100% and 99.48% |
| [INCART](https://physionet.org/content/incartdb/1.0.0/), I01, I02, I13, I30, I45 and I60 | 6 half hours with 12 channels, 257 a second | 14,319 | 99.99% | 99.92% | I02: 99.96% and 99.81% |

The few numbers in the finder were chosen with the first two databases in sight, and not one record at a
time. Of MIT-BIH, 12 records have more than 10 mistakes:

| Record | Beats | Missed | Too many | Found | Right |
|---|---:|---:|---:|---:|---:|
| 108 | 1,763 | 3 | 70 | 99.83% | 96.17% |
| 105 | 2,572 | 2 | 67 | 99.92% | 97.46% |
| 203 | 2,980 | 15 | 24 | 99.50% | 99.20% |
| 201 | 1,963 | 32 | 0 | 98.37% | 100.00% |
| 104 | 2,229 | 4 | 24 | 99.82% | 98.93% |
| 208 | 2,955 | 15 | 5 | 99.49% | 99.83% |
| 228 | 2,053 | 9 | 9 | 99.56% | 99.56% |
| 200 | 2,601 | 2 | 14 | 99.92% | 99.46% |
| 111 | 2,124 | 2 | 10 | 99.91% | 99.53% |
| 232 | 1,780 | 0 | 12 | 100.00% | 99.33% |
| 107 | 2,137 | 5 | 6 | 99.77% | 99.72% |
| 210 | 2,650 | 7 | 4 | 99.74% | 99.85% |

- At 100, 1,000 and 2,000 samples a second, and upside down, MIT-BIH gives the same: 99.90% or 99.91%
  found, 99.76% or 99.77% right.
- Half of the marks are within 3 ms of the annotation in MIT-BIH and 88% within 20 ms. The others are
  beats with two peaks, or the marks are on another channel than the annotation.
- **What is unlike the others comes first.** In the 38 records of MIT-BIH that have at least five beats
  of another kind than most, 78% of them are among the first as many marks, and 87% among the first
  twice as many. That works where a beat is wide or early. Where most beats of a record are paced or
  look alike in the two channels (124, 232), it does not.
- Half an hour with two channels takes 0.2 seconds on an Apple M1 Max.
