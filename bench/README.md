# Measurements

- [Round trips](#round-trips): do labels come out as they went in?
- [Load test](#load-test): what happens when hundreds of people label at the same time?
- [Maps](#maps): how long does it take to arrange a million items?

## Round trips

`round_trips.py` gets the labels of public benchmarks, without their pictures and sounds, reads them as
the import does, writes them as the export does, and scores the result against the original with the
tool that is used for that benchmark. In this folder:

```bash
uv run round_trips.py                 # all of them: about 330 MB to download, then three minutes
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
- The boxes of DocLayNet are scaled to US letter, because its file does not say how large the pages were.

In others: CoNLL cannot hold names inside names, CTM has no speakers, Pascal VOC has whole pixels, and YOLO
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
