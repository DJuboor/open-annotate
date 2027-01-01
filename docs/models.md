# Models: letting them do part of the work

After this page you can let a project learn from the answers of your people, let any other model
label first, measure how often people agree with it, and let it finish the items it is sure enough
of.

What a model makes is a **suggestion**, drawn with dashed lines in the editor. People keep, correct
or remove it. A suggestion never counts as a finished label by itself. The one exception is the
[first pass](#first-pass-let-a-model-finish-what-it-is-sure-of), and only when you say so.

## Start the models

In a [checkout](../infrastructure/README.md#one-machine), one command starts OpenAnnotate together
with its models and connects them. It works with Docker and without:

```bash
just up --models
```

They run on the NVIDIA card when the machine has one, on the graphics card of a Mac, and otherwise
on the processor, which is slow. The first start downloads 5.9 GB. **Settings**, **Models** shows how
far that is, and on what they run. From then on `just up` alone starts them as well, `just down`
stops everything, and `just up --no-models` goes back.

| You want | Type |
|---|---|
| A model as well that answers questions about texts and pictures, and talks | `just up --models --language`. It needs Docker and an NVIDIA card with 24 GB or more, and downloads another 9 GB |
| A model as well that understands [sentences about pictures](#sentences), such as "the person holding an umbrella" | `just up --models --phrases`. It downloads another 2.5 GB, and needs an NVIDIA card with 8 GB or more, or a Mac with 16 GB |
| Organs outlined in [CT and MR](#medical-images-organs-and-outlines-from-clicks) | `just up --organs`, alone or with `--models` |
| The models on another machine, such as one with a better card | There, `just models --for http://192.168.1.20:8080`, with the address of OpenAnnotate. It prints three lines for the file `.env` of the machine with OpenAnnotate |

An NVIDIA card needs driver 580 or later, and with Docker the
[NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit). The
command stops and says so when something is missing, and never changes to the processor without a
word. On a Mac, it needs [uv](https://docs.astral.sh/uv).

The language model is [Qwen3.5-4B](https://huggingface.co/Qwen/Qwen3.5-4B) (Apache-2.0). It takes 55%
of the card, so the other models fit beside it. With 48 GB, `OA_LANGUAGE_WEIGHTS=Qwen/Qwen3.5-9B` in
`.env` is the larger one. We have not run either of them on a card ourselves yet.

Without just, see [Installing](../infrastructure/README.md#one-machine). Kubernetes and AWS have a
setting for it: `models.enabled` in [the chart](../infrastructure/helm/README.md) and `model_server`
in [Terraform](../infrastructure/terraform/README.md).

## Which model for what

| You want | Use | Needs |
|---|---|---|
| Answers like those your people gave | [What the project learned](#let-the-project-learn-while-people-label) | 50 finished items |
| Boxes and outlines like those your people drew | [A model trained on your labels](#train-a-model-on-your-labels) | 20 finished pictures, better a few hundred, and the [model server](#run-the-model-server) |
| Answers to questions, and how sure they are | A decision model | A key of a provider, or your own machine |
| Answers, marked words, boxes in pictures | A model with the OpenAI chat API | A key, or Ollama or vLLM on your own machine |
| People, companies, drugs and other names marked in texts and chats | The [model server](#mark-names-in-texts-before-anybody-reads-them) | A machine. It needs no graphics card |
| Everyday things in a picture, or followed through a video | [The built-in finder](#find-everything-with-the-built-in-finder) | Nothing, it runs on the server |
| The heartbeats of ECGs | [The heartbeat finder](#find-the-heartbeats-of-ecgs) | Nothing, it runs on the server |
| What looks like one label, in all recordings | [Find it in all recordings](#find-what-looks-like-one-label-in-all-recordings) | Nothing, it runs on the server |
| What you drew in a video kept on its object | [Following](#follow-in-videos) | Nothing, it runs in the browser |
| An outline from a click | **Smart select** | Nothing, it runs in the browser |
| Everything that looks like one label | **Find the rest** | A graphics card in the computer of whoever labels, or the model server |
| Search by meaning, and maps of pictures, texts and recordings | [Built-in models](#what-is-built-in) | Nothing, they run on the server |
| Pages of documents as text: blocks in their order, [tables with rows and columns](labeling/documents.md#tables), formulas | The [model server](#run-the-model-server) with a [model that reads](../services/ml/README.md#reading-pages) | A Mac or a graphics card, and 3.3 GB of memory. Without it, tables of PDFs still get rows and columns from their words |
| [Speech as text, with who speaks](#speech-as-text) | The [model server](#run-the-model-server) | A machine with 6 GB of memory to spare, faster with a graphics card |
| Boxes by any class name, [sounds and animals by name](#find-sounds-by-name), text in pictures, outlines followed through a video, better search by meaning | The [model server](#run-the-model-server) | A machine, better with a graphics card |
| What a sentence describes, such as "the cup on the left" | The model server with [`--phrases`](#sentences) | A graphics card or a Mac |
| [Pages as text](labeling/documents.md#from-pages-to-text), with headings, tables and the order of reading | The model server, for tables and scans with [a model that reads](../services/ml/README.md#reading-pages) | For the model that reads, a graphics card or a Mac |
| Organs, bones and vessels in CT and MR, before anybody opens them | [TotalSegmentator](#organs-before-anybody-opens-the-scan) | A graphics card or a Mac. On a processor it takes minutes for each scan |
| A lesion outlined on all slices from a few clicks | [nnInteractive or SAM-Med3D](#a-lesion-from-a-few-clicks) | You start it yourself, for nnInteractive with an NVIDIA card |
| What your own code finds | [A function of your own](#use-a-function-of-your-own) | Python |
| Somebody to talk with, to compare models or make examples for training | [Conversations with models](projects.md#conversations-with-models) | A model with the OpenAI chat API, or a function of your own |

## What is built in

These models come with OpenAnnotate and need no key, no graphics card and no other server. What runs
on the server sends nothing anywhere.

| It does | With | Size | Runs |
|---|---|---|---|
| [Finds and follows everyday things](#find-everything-with-the-built-in-finder) | D-FINE small (Apache-2.0) | 11 MB | On the server |
| [Follows what you draw in a video](#follow-in-videos) | UETrack small (Apache-2.0) | 23 MB | In the browser |
| [Outlines what you click on](#select-with-a-click) | EdgeTAM (Apache-2.0) | 15 MB | In the browser |
| [Finds the rest](#find-the-rest) of what you marked | Grounding DINO tiny (Apache-2.0) | 151 MB | In the browser, with a graphics card |
| Says which pictures are similar, and finds them by words | CLIP (MIT) | 153 MB | On the server |
| The same for texts | MiniLM (Apache-2.0) | 23 MB | On the server |
| Says which recordings sound similar | CLAP (Apache-2.0) | 162 MB | On the server |
| Says which voices are similar | ReDimNet2 (MIT) | 19 MB | On the server |
| Reads what is said, to put recordings about the same thing together | Whisper base (Apache-2.0) | 78 MB | On the server |

The last three make the [maps](data.md#explore-a-dataset) of recordings. Whisper takes about 5.5
seconds of a processor for a minute of speech. In short recordings it got 5 of 100 words wrong in
English, 12 in Spanish and 22 in German. That is enough to sort recordings. For text that people
correct, connect the [model server](#run-the-model-server). Maps of time series, the
[heartbeats of ECGs](#find-the-heartbeats-of-ecgs) and the shapes that repeat in recordings come from
calculations and need no model.

They are 637 MB together. The container image has them. `pip install` downloads them at the first
start, and a server that runs from a checkout gets them with:

```console
openannotate-server fetch-models
```

## Find everything with the built-in finder

In a picture or a video, click **Find everything** or **Find and follow everything**
(<kbd>Shift</kbd> <kbd>G</kbd>). A picture is answered at once. A video of ten seconds took 6 to 9
seconds on a laptop, and a minute in Full HD 42. You can label meanwhile.

Then check what it found. <kbd>Enter</kbd> says that the selected one is right,
<kbd>Backspace</kbd> removes it, and both go to the next one. **All are right** (<kbd>Shift</kbd>
<kbd>Enter</kbd>) keeps the others together. What you labeled before is not suggested again.

It knows 365 everyday things, such as people, cars, buses, boats, dogs, chairs, cups and traffic
signs. It understands the names of your classes in about 15 languages, also wide ones such as
"Vehicle". Below the button you see which of your classes it looks for and which it does not know. It
makes boxes, and is missing where no class takes them.

What to expect, measured on eight videos that were kept apart for it. Of 100 objects:

| | |
|---|---|
| Followed well from beginning to end | 29 |
| Followed, but in several pieces | 8 |
| Followed for a part of the time | 27 |
| Left for you to draw | 35 |

With them came 27 suggestions to remove. It is good at people and vehicles in plain view. It is weak
at things smaller than 6% of the height of the picture, in crowds, and with dancers, whom it mixes
up. For things of your own trade, [train a model](#train-a-model-on-your-labels).

**For all videos or pictures of a project**, open **Models**, choose **Built-in finder** and click
**Try it on …**. It is tried on a few first, like [any other model](#get-suggestions).

It leaves about half of the processors of the server to others. While it looked through a video on a
machine with 10 processors, the server took about 800 MB more memory, however long the video was.

## Find the heartbeats of ECGs

Open an ECG and click **Find the heartbeats** (<kbd>Shift</kbd> <kbd>G</kbd>). For all recordings of
a project, open **Models**, choose **Heartbeat finder** and run it. It needs a class that marks
moments and is called Normal beat, Normal, Heartbeat, Beat, QRS or R peak, in the label schema. Every
beat gets that class.

**It says where beats are, not of which kind.** The beats that look least like the others in their
recording come first, so the ones to change are mostly at the beginning of the list.

What to expect, compared with the beats that experts marked in public recordings. A mark counts when
it is within 150 ms of the beat:

| | Beats | Found | Marks that are right |
|---|---:|---:|---:|
| MIT-BIH Arrhythmia, 48 recordings of half an hour | 109,494 | 99.90% | 99.76% |
| MIT-BIH Supraventricular Arrhythmia, 78 of half an hour | 184,583 | 99.97% | 99.93% |
| INCART, 6 of half an hour with 12 channels | 14,319 | 99.99% | 99.92% |

- It uses all channels that look like an ECG and leaves the others alone. In two nights of sleep
  without an ECG it found no beats.
- The worst recording is 108 of MIT-BIH, with much noise: 99.83% found, and 96.17% of the marks right.
- Half of the marks are within 3 ms of the experts in MIT-BIH and 88% within 20 ms. If you need the
  exact tip of each beat, look at them.
- Ventricular flutter has no single beats. What it marks there is of no use.
- In the 38 recordings of MIT-BIH with at least five beats of another kind than most, 78% of those
  were among the first as many marks. If most beats are paced, this does not work.

[How this was measured](../bench/README.md#heartbeats), with the worst recordings one by one.

## Find what looks like one label in all recordings

In measurements over time, **Find the rest** looks through the recording that is open. **In all
recordings** (<kbd>Shift</kbd> <kbd>K</kbd>) looks through the others of the project, and nobody has
to open them. People who manage the project have it.

1. Mark one example, such as a fault of a machine, and select it.
2. Press **In all recordings**. You can leave the page while it looks.
3. Move the slider until the places just before the border are right and those after it are not. The
   page shows both sides. The cross leaves a single one out.
4. Press **Suggest**. Each place becomes a suggestion in its recording, with how much alike it is as
   the confidence, and people check it there.

It compares the shape on the channels of the label, in the same way as the editor. Recordings may have
another rate. A channel counts as the same when it has the same name, whatever its capital letters.
Recordings that are finished or that somebody works on stay as they are, and the page says how many
those are, and how many lack the channels. At most 20,000 places are shown, the most alike ones.

What others suggested in these recordings stays. Only where a moment has another class at the same
place, such as a normal beat, the new one takes its place. **Take them back** undoes it.

400 recordings of ten minutes with two channels and 1,000 samples a second, in which the same jolt came
8,000 times, took 39 seconds on an Apple M1 Max that had much other work. It found 7,957 places.
Another run took 103 seconds.

## Mark names in texts before anybody reads them

The [model server](#run-the-model-server) finds people, companies, places, drugs, or whatever your
classes are called, in texts and chats. It needs no key, no training and no graphics card.
`just up --models` starts and connects it.

1. In a project whose classes mark words, open **Models**, choose **Model server** and try it on a few
   texts. People then get them with the names marked.
2. Say in the **description** of each class what belongs to it and what does not, in the label schema.
   The model reads it, and that helped in most of what we measured.
3. Open [**Words and limits**](#try-which-words-a-model-understands) to see what it marks in 50 texts,
   and how sure it should be for each class.
4. Run it on the others.

Whoever labels goes from one suggestion to the next. <kbd>Enter</kbd> says that it is right,
<kbd>Backspace</kbd> removes it, and another digit gives it another class. <kbd>Shift</kbd>
<kbd>Enter</kbd> takes all that are left, and <kbd>Shift</kbd> <kbd>Backspace</kbd> removes them. For a
single text, <kbd>Shift</kbd> <kbd>G</kbd> asks the model.

What to expect, measured on public texts that people had marked, up to 500 of each, with a
description for each class and at the usual limit of 30%:

| | Found | Right | Same names | Work left |
|---|---|---|---|---|
| Articles about politics in English, 8 classes ([CrossNER](https://github.com/zliucr/CrossNER)) | 80% | 60% | 64 (62 to 67) | 33 (30 to 36) |
| Articles about science in English, 16 classes (the same) | 75% | 58% | 62 (59 to 65) | 38 (35 to 42) |
| Drugs and diseases in English abstracts ([BC5CDR](https://ftp.ncbi.nlm.nih.gov/pub/lu/BC5CDR/)) | 71% | 69% | 63 (61 to 65) | 39 (37 to 41) |
| Sentences from German news and Wikipedia, 4 classes ([GermEval 2014](https://huggingface.co/datasets/GermanEval/germeval_14)) | 72% | 39% | 48 (43 to 52) | 52 (47 to 59) |
| Short posts in English, 6 classes ([WNUT-17](https://github.com/leondz/emerging_entities_17)) | 61% | 32% | 38 (34 to 42) | 68 (62 to 75) |
| Sentences in Chinese, 5 classes ([MultiCoNER](https://multiconer.github.io)) | 50% | 36% | 32 (29 to 36) | 74 (69 to 78) |
| News in Thai, 7 classes ([Thai NER](https://huggingface.co/datasets/pythainlp/thainer-corpus-v2.2)) | 42% | 63% | 38 (34 to 41) | 68 (65 to 72) |

*Same names* is the F1 for names with exactly the same words and class. *Work left* counts a missing
name as 1, one to correct as half, and one to remove as a fifth, where marking everything by hand is
100. In brackets is the range that it likely lies in with other texts of the same kind.

- **It is best in articles and abstracts**, and weak in short posts full of slang.
- **Many wrong finds** come where most texts have no name at all, as in the German sentences and the
  posts. There a limit of 90% was best for the F1, and about 50% for the work that is left.
- **English and German work best, Chinese and Thai are weak.** In Thai it marks whole phrases between
  two spaces. Try other languages on your own texts first. It was trained on many, but we measured
  only these.
- **Names only.** It does not say who works where, and it does not fill in the attributes of a label.
- **Describe a class before you give it more words.** With other words as well, it found 88 in
  place of 80 of 100 names in the articles about politics, and half of its finds were wrong in place of
  40%. The work left was the same, in German more, and it took three to five times as long.
- Of one class, names never overlap. Names of two classes can lie inside each other.

Where that is not enough, try a large language model, see [Connect a model](#connect-a-model). A small
one is no help: Qwen3.5-0.8B, of 1.7 GB, left more to do than marking everything by hand, in English
posts and in German.

## Let the project learn while people label

Every project with questions about the whole item learns to answer them. It needs no key, no
graphics card and no other server. It begins by itself when people have finished 50 items, and
learns again in the background whenever there are a tenth more. Until you let it help, nothing
changes for the people who label.

1. In the project, open **Models**. The large number says how often it was right about the last 100
   answers. Each was compared before the project learned it, so this needs no test set.
2. Look at **Is more labeling still worth it?** When the curve is flat, more answers hardly make it
   better. **What it mixes up** shows the items behind its mistakes.
3. Click **Let it help**. From now on people get more of the items it is unsure about, and see its
   answer where it is sure. <kbd>Enter</kbd> says that it is right. If that was the only question,
   <kbd>Enter</kbd> submits the item as well.
4. Under **How it helps** you can change each part. **Keep some items without its answer** is what
   goes on showing how good it is, because people tend to agree with what is already there.
5. When it could finish some items by itself, **See its answers** lets it answer everything that is
   open. It is then measured and finishes items like any other model, see [First
   pass](#first-pass-let-a-model-finish-what-it-is-sure-of).

![The Models page of a project. The project learned from 300 aerial photos and was right about 87 of the last 100 answers it had not seen. A curve rises from 69% after 50 answers to 87% after 300. Below, it could finish about 450 of the 750 images that are left.](images/models-learned.webp)

What to expect, measured on public datasets with the answers people gave. The numbers are how often
it is right about items it has not seen:

| Question | Always the most frequent answer | After 100 answers | After 400 |
|---|---|---|---|
| Is this text message spam? | 87% | 95% | 97% |
| Which of 3 diseases does this bean leaf have? | 34% | 86% | 92% |
| Which of 21 places does this aerial photo show? | 5% | 77% | 90% |
| Which of 5 shapes does this galaxy have? | 38% | 77% | 82% |
| Which of 20 topics is this news post about? | 5% | 52% | 68% |

It learns choices, several choices, yes or no, and ratings, about pictures, texts and chats. Of
videos and documents it sees only the first picture. It does not learn questions with a free answer,
questions about a part of an item, things to mark, or anything about sound. How good a long answer
is, and which of two is better, it could not learn in our tests. When it is no better than always
giving the most frequent answer, the page says so and it proposes nothing.

In a project with a million texts and 50,000 answers, learning the first time took 5 seconds of a
processor and 1.1 GB of memory, and learning again 2 seconds.

## Connect a model

You need to be an owner or administrator.

1. Open **Settings**, **Models**, **Connect a model**, and choose one.
2. Enter the key and click **Connect**. The key is stored encrypted and never shown again.
3. The model is asked a few test questions, and you see what it can do. Under **Try it**, ask it
   about an item of yours. Nothing is saved, and you see how fast it answered.

| In the list | Offers |
|---|---|
| **Fastino GLiDE**, **Google Gemini Decision 2**, **OpenAI Decisions**, **TypeSafe Jev**, **OpenRouter** | Decision models of these providers |
| **Clef or Kev on your own machine** | Open decision models. Enter the address of your server |
| **Ollama**, **OpenAI**, **OpenRouter**, **vLLM**, **Another service** | Language and vision models with the OpenAI chat API |
| **OpenAnnotate model server**, **A model of your own** | Any server that speaks the OpenAnnotate model protocol |

The list shows a price for a million tokens where there is one. Check it with the provider.

Before you connect a hosted model, know that the texts or pictures of your items are sent to it.
The page names the address, and whether it is inside your network. Enter a fixed version of the
model if there is one: what you measure is only true for the version you measured.

What each kind cannot do:

- **Decision models** answer yes or no, choices, ratings, and which response is better, about texts,
  chats and pictures. Questions for a text, a number or a ranking are left to people, and so are
  choices with more than 254 options.
- **Chat API models** do not draw outlines, masks, key points or relations. Small ones that never
  answer in the form they are asked for can still be used to [talk
  with](projects.md#conversations-with-models).
- **Chats with pictures** go only to models that said in the check that they see pictures. Chats with
  videos, sounds or files go to none. They are left to people, never sent with something missing. The
  page says how many before a run, and again after it.

## Get suggestions

**For one item:** in the editor, click **Ask a model** (<kbd>Shift</kbd> <kbd>G</kbd>), choose the
model, and click **Ask**. Where the [built-in finder](#find-everything-with-the-built-in-finder) has
that key, the button beside it is **Ask another model**. Only models that can make a label of this
project are there: one that only finds boxes is missing where every class takes outlines. In a video,
a connected model that finds things by name can look through **Whole video** or **This frame**.

**For many items:** in the project, open **Models** and follow [First
pass](#first-pass-let-a-model-finish-what-it-is-sure-of), or use code:

```python
import openannotate as oa

client = oa.Client()
project = client.projects.get("Mail topics")
job = project.suggest("keywords", limit=100)
print(job.result["labeled"], "labeled,", job.result["failed"], "failed")
```

**In videos**, a connected model that finds objects in pictures is asked about 10 frames of every
second, and what it finds is followed from one to the next, as the built-in finder does it. It works
for any class that the model finds by its name. A class that takes boxes gets boxes. A class that takes
only outlines gets a new outline in each of these frames.

**Long recordings and documents** may take their time: five minutes, one more second for each second of
a recording, and ten for each page. They are sent two at a time.

Items that somebody works on or has finished are left alone. A task that somebody only looked at
starts from the newest suggestions when they open it again. A new run of the same model replaces its
earlier suggestions. With `prioritize=True`, people get the items first that the model is least
sure of.

Labels that you made elsewhere can come in as suggestions too, see [Import
labels](data.md#import-labels).

## Try which words a model understands

A detector finds things by their name, and another word for the same thing can find more of them. In
a project with pictures, texts or chats, open **Models** and click **Words and limits**. You need the
[model server](#run-the-model-server), or for pictures the built-in finder.

1. Type what to look for and press <kbd>Enter</kbd>. The boxes appear on 50 pictures, one picture
   after the other, and in texts the names in their colors. What people finished comes first. Of a
   long text you see the places around what was found.
2. Type another wording below a class. Each has its own color. Point at one to see only what it
   finds. A class can have five.
3. Move the slider of a class to say how sure the model has to be. The pictures change at once.
4. Click **Run it on … pictures**. The run uses exactly these words and limits, and so do the
   editor and every later run of this model. **Only keep** stores them without a run.

**Which wording is better** you see from 10 finished pictures on: how many things it found, how many
finds are wrong, and the work that is left for people. Drawing every box by hand is 100. A missing
box counts 1, one to correct half, and one to remove a fifth. Half of the finished pictures propose
the limits. The other half says how good the choice is, with the range it likely lies in. With no
finished pictures you see what each wording finds, but not which is better.

Each further wording asks the model once more about every picture, so a run with two takes twice as
long. Where two wordings find the same thing, the surer one is kept. More wordings are not always
better: they also bring more wrong finds.

**Runs so far** shows the words, the limits and the model of each run, and marks what was not the
same in the run before. The wordings are part of the label schema. You can also edit them there,
under **Words for models**, and they travel with its exports. The description of a class is for
people, for language models, and for the model that [finds names in
texts](#mark-names-in-texts-before-anybody-reads-them). A detector for pictures does not use it.

In the API, `class_prompts` gives other words for one run, one or a list for each class, and
`limits` how sure the model has to be for each class. What you leave out is taken from the project.

### Sentences

A detector looks for words. Asked for "the person holding an umbrella", it marks people and
umbrellas. `just up --models --phrases` adds a model that reads the sentence, Falcon Perception
(Apache-2.0). Type the sentence where you type other words: under **Words and limits**, as the words
of a class, or where the editor asks a model.

![Words and limits in a project with pictures of animals. Below the classes stands "the animal closest to the camera", read as a sentence by Falcon Perception, with 42 finds. On five of six pictures a box is around the nearest animal, and on one with elephants there is none.](images/models-words.webp)

**Three words or more are a sentence.** Shorter names still go to the detector, which is quicker, and
better at names of two words. The line below the words says who reads them. Click a picture to see
which model found what.

What to expect, measured on 265 phrases about 232 pictures. People had marked what 198 of them
describe, and 67 describe something that is not in the picture:

| Of 100 | Falcon Perception | The detector (LLMDet tiny) | The same at its best limit, 60% |
|---|---|---|---|
| Phrases with all of it found and nothing else | 66 (60 to 72) | 11 (7 to 15) | 31 (26 to 36) |
| Things found | 84 (79 to 89) | 36 (28 to 46) | 7 (5 to 11) |
| Phrases that it rightly said are not there | 75 (63 to 85) | 3 (0 to 8) | 87 (78 to 94) |

At 60% the detector is mostly silent, which is right only when there is nothing.

- **It says too often that something is there.** Of four sentences about something that is missing, one
  still gets a box, and the model can be very sure of it. Look at the finds under [Check
  objects](#check-what-was-found-object-by-object).
- **Where a sentence describes several things,** it got all of them and nothing else in 36 of 100.
- **Its limit belongs to the sentence**, not to each object: it says how sure the model is that there is
  any such thing. So all finds of one sentence in a picture are equally sure.
- **It takes longer.** On a busy Apple M1 Max, a picture took about 4 seconds with one sentence, the
  detector about 1. Most of that is looking at the picture, so more sentences cost little.

Half of the phrases come from a collection of the institute that made the model, which may flatter it.
[The page of the model server](../services/ml/README.md#sentences) has all numbers.

## Select with a click

**Smart select** in the image editor outlines what you click on. The model (EdgeTAM, Apache-2.0)
runs in the browser of whoever labels, so no picture is sent anywhere.

1. Click the object, or drag a box around it.
2. Click to add a part, <kbd>Alt</kbd> click to take one away.
3. Press <kbd>Enter</kbd> to keep it.

One click may select only a part of the object, or too much. A box works better.

Before the first click the model looks at the picture. On an Apple M1 Max that takes 0.2 seconds, and
1.5 on a page whose address does not begin with `https://`, because there browsers do not let pages
use the graphics card. While you label one picture, it looks at the next. A click takes up to 0.2
seconds on both.

If the tool is missing, the model is not installed, as in a server that runs from a checkout. Get it
[with one command](#what-is-built-in).

## Follow in videos

What somebody draws in a video [stays on its object](labeling/video.md#what-you-draw-is-followed) in
the frames that come. UETrack (small, Apache-2.0) does that in the browser of whoever labels, so no
video is sent anywhere. The browser downloads 23 MB for it once.

It works in Chrome, Edge, Firefox and Safari, and without a graphics card too. Where a page may not
use the graphics card, as at an address that does not begin with `https://`, it looks at every third
frame and is slower.

Outlines and brushed areas change their form with the object. The model of **Smart select** makes them
anew in every frame, inside the box that was followed. That needs the graphics card. Without it, or
when that model sees something else there than what was drawn, an outline only moves and grows with
the object, and a brushed area stays where it is.

If a connected model can track in videos, such as the [model server](#run-the-model-server), it
follows outlines and brushed areas instead. Boxes are always followed in the browser.

If the switch **Follow what I draw** is missing under a video, the model is not installed. Get it
[with one command](#what-is-built-in).

## Find the rest

In images and video, [mark one thing and get the others](labeling/images.md#mark-one-get-the-others).
There are two ways, and the editor chooses by itself:

- **In the browser**, with Grounding DINO tiny (Apache-2.0). No picture is sent anywhere. The first
  time, the browser downloads 150 MB. It needs WebGPU with `shader-f16`, which current browsers offer
  on most computers with a graphics card, and only when the address of OpenAnnotate begins with
  `https://`. Without it the tool is missing.
- **On the [model server](#run-the-model-server)**, or any connected model that finds things by
  example. It is used as soon as it is connected, because it is right more often and works on every
  device. If it does not answer, the browser takes over.

On 190 public pictures with one random object as the example, this is how much of the rest it found
before anybody moved the slider, and how much of what it showed was right, on average:

| | Found | Right |
|---|---|---|
| In the browser | 59% | 53% |
| Model server | 66% | 63% |

It does better on photos of everyday things and aerial pictures than on blood cells, which were part
of it. With the slider at its best place, 67% and 74% of what it shows are right.

## Check what was found, object by object

Judging a box takes a moment, drawing one or opening its picture takes much longer. **Check objects**
in a project shows everything a model suggested of one class as a wall of small pictures, across all
pictures that nobody is working on. It is there for boxes, outlines and masks in images, for
everybody who may review.

![Check objects in a project with photos of wildlife cameras. Twelve small pictures show what a model called a wildebeest, among them two trees and a buffalo. Beside them, a table says for each class how many are right, how many were found and how many are left.](images/models-objects.webp)

- <kbd>R</kbd> says right and <kbd>W</kbd> wrong. <kbd>C</kbd> and the key of a class say what it is
  instead. <kbd>O</kbd> opens the picture, <kbd>Space</kbd> shows more of what is around the object,
  and <kbd>⌘Z</kbd> or <kbd>Ctrl</kbd>+<kbd>Z</kbd> takes back the last step.
- Point at an object and press the key. Drag over many, or hold <kbd>Shift</kbd> with the arrows, and
  the key is for all of them. What is decided leaves, and the next ones move up.
- <kbd>Enter</kbd> says that everything else on the page is right.
- On a phone, tap what is wrong, or sweep over it, and say with one button that the rest is right.
  Hold a finger on an object to see it large and to give it another class.

The least sure come first, and objects of about the same size together. One in four comes by chance
instead, without a sign on it. Several people can check one class at the same time: nobody gets what
somebody else has on the screen.

Whoever opens one of the pictures next starts from what was decided: wrong objects are gone, right
ones are confirmed, changed ones have their new class, and the rest are still suggestions. What the
model said is kept beside it. When a model looks at the pictures again, what people decided stays,
and nobody is asked about the same object twice. A picture that somebody has open is left alone.

### How good the model is at each class

Two numbers stand beside every class. Both are ranges that hold the true share in 95 of 100 cases.

- **Right** (precision): how many of the objects that the model marked are right. Only those that came
  by chance count, because the others were shown for being doubtful.
- **Found** (recall): how many of the objects that are there the model marked. The page cannot show
  what is missing, so this comes from pictures that people labeled without seeing suggestions: some
  that are kept for it (**Keep some items without it** under **Models**, or the button on this page),
  and those that people finished before the model came along. It is the share of what people found,
  and people miss things too. An object under another class counts as not found.

Objects in one picture are often right or wrong together. The ranges therefore count pictures, and are
wider than the number of objects suggests. Below 20 objects in 10 pictures it says "too few", and
about how many more it takes. Pictures that somebody labels by hand do not count for **Right** any
more.

### Finish the rest without opening it

Set the **goal for every class** above the list, 90% to begin with. Once the lower end of both numbers
reaches it for every class, people who manage the project can finish the pictures that are left with one
button. Their labels are what was decided, and what the model marked otherwise. For **Right** it is
enough that objects as sure as those that are left reach the goal, or that none are left.

- Of 100 pictures, 5 still go to people who do not see suggestions, or more when the project keeps
  more. So the numbers go on, and show when a model gets worse.
- Pictures that somebody works on stay open, and so do those where an object lacks an attribute that
  it needs.
- Such pictures say in their history and details that nobody opened them. The list of tasks finds them
  with **Finished by a model**, and the OpenAnnotate JSON Lines export has `finished_by` for each item.
- **Open them again** takes it back for all of them. What was decided about single objects stays.

It is not there in projects where every picture needs a person: with a required question or relation, or
with a class whose objects are not marked with boxes, outlines or masks.

## First pass: let a model finish what it is sure of

A model says how sure it is of each answer. The first pass checks that against people: a sample is
answered by both, and you see from which sureness on they agree often enough. The model then
finishes the items above that line, and people get the rest.

It works in projects that only ask questions. A model cannot say how sure it is that it found every
car, so projects where people mark objects always need people. There it can still suggest.

1. In the project, open **Models** and click **Try a model**. Choose the **Model**, leave **How
   many** at 300, and click **Try it on 300 …**. For a first look 10 are enough: **Look at its
   answers** shows them one after another.
2. People label as usual. They get these items next and do not see what the model said. If people
   have finished items already, choose **Items people finished** and you see the result at once.
   When too few are compared, **Give people … images to compare** has them answer more this way.
3. Come back to **Models**. The curve needs 20 compared answers to appear, and 100 above the line
   before it proposes one.
4. Under **At least this much must be right**, choose your goal. The handle moves to the lowest
   sureness that surely reaches it. Drag it to compare others: the large number and the pictures of
   what was right and wrong change with it.
5. Click **Let it answer the other …**. This finishes nothing yet.
6. Look at the numbers and pictures again, then click **Finish …**.

![The Models page of a project. In large type, the model would finish almost 300 of 750 images, about 100% right and surely at least 96%. Beside it a curve with a handle shows how often it is right against the share of images it finishes, with the goal at 95%.](images/models-first-pass.webp)

This picture shows an invented model. It is right about 90 of 100 images, too few to finish all of
them. Where it is at least 90% sure, it was right every time on the 123 images that people answered
as well, so it may finish almost 300 of the 750 images left.

**Read the curve.** To the right the model finishes more items, and usually agrees less with people.
The gray band is where the true number probably lies (a 95% interval). A line is proposed only when
the bottom of the band reaches your goal, because 19 of 20 can be luck. A narrower band needs more
compared items. With 300, people may disagree with at most 7 before 95 of 100 is no longer certain.

### Can it judge for you?

On the same page, each question has the numbers that decide this, on one scale:

- **Same in both orders.** Models like the response they read first. So every comparison, of two
  responses or more, is asked twice, the second time in the opposite order. When both answers are the
  same, that is the answer. When they differ, it is the mean of both, and half as sure. This number is
  there before anybody has answered.
- **People with each other** and **The model with people**, on the same items. If people agree in 75
  of 100, a goal of 95 asks a model for more than they manage themselves. It takes 20 items that
  several people answered, so set **Settings** to two or three people for each item during a trial.
- **Whether it agrees with the others as well as each of your people does.** One person at a time is
  left out, and the page counts for how many of them the model is as close to everybody else. It may
  lose by 10 of 100 items at most, and that has to be certain. This is the [alternative annotator
  test](https://arxiv.org/abs/2501.10970). It takes three people who each answered 30 of the same
  items, and 50 items in all.
- **How often the answer is yes**, or each option. A model that says yes to 70% is no proof that 70%
  are right. The page says what that becomes when its errors are taken into account, with a range,
  and about how many more items would halve the range. Only items that were chosen at random count, as
  those of a trial are. Items that people got because the model was unsure do not. It takes 30.

How a language model is asked: each question with a **weight** is a request of its own, and the model
is not told the weight. All others share one request. That makes a rubric with ten criteria cost about
ten times as much to read, and the price before a run counts all of it, both orders included.

[Criteria that came with a prompt](data.md#criteria-for-each-prompt) are asked the same way: one
request for each, about all responses, without its points. Before a run, the page says how many
requests an item needs, and with 20 criteria it is 20. All criteria of all prompts are one question
here. An item is finished only when the model is sure enough about every criterion of every response,
so with many of them few items are. Let people check those answers instead, which is much faster than
answering.

In a simulation of 1,000 projects with a known share and models that err in different ways, 96 of 100
of these ranges held the truth.

### Keep checking

People go on to check 5 of 100 of the items that the model could finish, without knowing what it
said. Choose another share next to **kept for people to check**. At the top of the page you see how
the model does on them. If it falls behind your goal, the page says **The model no longer reaches
your goal**.

**Take back …** undoes it: everything this run finished is open again.

Under **While people label** you choose whether people see suggestions, which goes for those of an
assistant and of a file as well. It is faster, but people tend to agree with what is there, so those
items do not count when the model is measured.

### When not to trust it

- **The items changed.** The measurement is about the items you had. When new ones come from another
  source or another month, measure again. The page can still offer to finish items by the old
  measurement, so look at what people checked since then.
- **Nothing fits.** Decision models rarely say that no answer fits. A [study of customer service
  requests](https://arxiv.org/abs/2611.22949) found that this explains most of their distance to
  large language models. Look at the items with "none of these" or "other".
- **Judging whether an answer is correct.** Given no reference answer, decision models are lenient.
  In [one study](https://arxiv.org/abs/2612.12159), Jev rejected 63% of the wrong answers in a set
  of 97 questions, and a large language model that reasons 94%. A reference answer in your
  data helped much.
- **Rare answers.** Agreement is counted over all items. If 1 of 100 is dangerous and the model
  misses all of those, it still agrees 99 times. Look at **What it mixes up** on the same page.

[BenchLeader](https://www.benchleader.com/decision-models) compares decision models. Which one is
best on your data only a trial tells.

**From code:** open **Do this from code** at the bottom of the page. It shows the same steps with
the addresses of your project.

## Compare models

Run each model on the items people have finished. Then open **Quality**, **Model**, and choose a
model in the list below the result. The page says how much of it is right, and shows with pictures
where the model and people differ. If the model gives a confidence, drag the line to see how many
suggestions are left and how many of those are right, and look at **How often it is right when it is
that sure** before you rely on the confidence.

If the label schema has the questions `absent` and `not_exhaustive` with the classes as options, a
suggestion counts only for classes that are marked or absent. More suggestions than labels are no
mistake for a class of which not every one is marked. LVIS counts the same way.

**As papers report it** gives the numbers that are published for your kind of data, counted over all
finished tasks. Choose a class in the table above to see them for that class.

| Labels | Measures |
|---|---|
| Boxes, outlines, masks | F1 at an overlap (IoU) of 0.5 and 0.75 |
| Tables | GriTS, for which cells there are and for what they say |
| Marked text | F1 for exactly the same first and last character |
| Masks in scans | Dice, over all slices |
| Objects in videos | IDF1, and F1 by the overlap over all frames |
| Speakers | DER, without tolerance at the edges and with speech at the same time |
| Transcripts, text read in pictures | WER and CER, without capital letters and punctuation in speech |
| Equal parts, such as sleep | the share of parts with the same class |
| Moments, such as heartbeats | F1 within 150 ms |

For DER, WER and CER, lower is better. Words are compared by speaker, and speakers belong together
by the time that they share. For marked text, **Found when exactly the same** makes the rest of the
page count that way too.

```python
job = project.suggest("keywords", finished=True)
found = project.evaluate(job.result["origin"])
print(f"{found['accuracy']:.0%} right on {found['task_count']} tasks")
```

If people started from the suggestions of a model, it looks better than it is. The page says when
that is so. `finished=True` uses only tasks that people finished without help.

## Use a function of your own

Any Python function that takes an item and returns labels can be a model. Save this as `topics.py`
and run it:

```python
import openannotate as oa


def topic(text):
    if "parcel" in text:
        return oa.answer("Topic", "Delivery", confidence=0.9)
    return oa.answer("Topic", "Quality", confidence=0.6)


oa.serve(topic, takes="text", port=8009)
```

Connect it under **A model of your own** with the address `http://localhost:8009`, or from code:

```python
client.models.connect("keywords", "http://127.0.0.1:8009")
```

- `takes` is `text`, `image`, `chat`, `audio`, `video`, `document`, `series`, `pointcloud` or
  `volume`. A picture comes as an image of Pillow, a chat as a dict, and a sound, a video or a PDF
  as a path. The last three come as [arrays](#recordings-over-time-point-clouds-and-medical-images).
- `makes` is what comes back: `answer`, or marks such as `bbox`, `mask` or `span`. The functions
  `oa.box`, `oa.span`, `oa.table` and so on make them.
- When OpenAnnotate runs on another machine or in Docker, pass `host="0.0.0.0"` and an `api_key`,
  and connect with an address that the server can reach. For Docker on the same machine that is
  `http://host.docker.internal:8009`.

Return `True` or `False` for yes or no, a number for a rating, and a list where several options can
be right. Such a model answers questions about the whole item, not about a single message or
response. It cannot offer clicks to outline, tracking, or make embeddings for search by meaning. For
those, copy the example in the [model server](../services/ml/README.md).

### Recordings over time, point clouds and medical images

A function gets what people see, as arrays of numpy, so the numbers in its labels fit without any
conversion. This one marks every moment at which the force is above 20:

```python
import numpy as np
import openannotate as oa


def too_strong(recording):
    force = recording.channels["force"]
    above = np.flatnonzero(np.diff((force.values > 20).astype(int)) == 1) + 1
    return [oa.segment("Too strong", t, t, channels=["force"]) for t in force.times[above]]


oa.serve(too_strong, takes="series", makes="segment", port=8009)
```

| `takes` | The function gets | With |
|---|---|---|
| `series` | `Series` | `channels` by name, each with `values`, `times` in milliseconds, `rate` and `unit` |
| `pointcloud` | `Points`, or `Drive` for scans that follow each other | `xyz` in meters, `intensity`, `color`. A drive has `scans` with their points, poses, times and pictures, and `cameras` with their lens |
| `volume` | `Volume` | `values` as slices x height x width, such as Hounsfield units, and the `matrix` from there to millimeters in the patient |

They are in `openannotate.files`, and need `pip install "openannotate-sdk[images]"`. A model server
that is not written with `oa.serve` gets the same files, with a type such as
`application/vnd.openannotate.series`. `openannotate.files.read(content)` opens them.

### The stages of sleep

[YASA](https://yasa-sleep.org) (BSD-3) says in which stage each half minute of a night is. It does not
come with OpenAnnotate. Install it next to the SDK, and on a Mac `brew install libomp` as well:

```bash
pip install yasa "openannotate-sdk[images]"
```

This is for the template **Sleep stages**:

```python
import mne
import numpy as np
import yasa
import openannotate as oa

# The channels as your files name them, the best first.
EEG = ["C4-M1", "C4-A1", "C3-M2", "C3-A2", "EEG Fpz-Cz"]
EOG = ["E1-M2", "LOC-A2", "EOG horizontal"]
STAGES = {"WAKE": "Awake", "N1": "N1", "N2": "N2", "N3": "N3", "REM": "REM"}
PART = 30_000  # milliseconds
VOLTS = {"V": 1, "mV": 1e-3, "uV": 1e-6, "µV": 1e-6}


def first(names, channels):
    for name in names:
        if name in channels:
            return channels[name]
    raise ValueError(f"None of {names} is in this recording. It has {list(channels)}")


def stages(recording):
    eeg, eog = first(EEG, recording.channels), first(EOG, recording.channels)
    volts = [np.nan_to_num(c.values) * VOLTS[c.unit] for c in (eeg, eog)]
    info = mne.create_info(["eeg", "eog"], eeg.rate, ["eeg", "eog"])
    night = mne.io.RawArray(np.array(volts), info, verbose=False)
    sure = yasa.SleepStaging(night, eeg_name="eeg", eog_name="eog").predict().proba
    return [
        oa.segment(STAGES[stage], n * PART, (n + 1) * PART, confidence=float(chances[stage]))
        for n, (stage, chances) in enumerate(zip(sure.idxmax(axis=1), sure.to_dict("records")))
    ]


oa.serve(stages, takes="series", makes="segment", port=8009)
```

**Channels have other names in each lab.** Write yours at the top, the best first: one EEG, best from
the middle of the head (C3 or C4) against the other ear, and one EOG. If none of them is in a
recording, the model says so, and lists the names that are. Both channels need the same rate. YASA
can also use the EMG of the chin, which these files have only once a second.

Connect it, and run it over your nights on the page **Models**. We tried it on two nights of
[Sleep-EDF](https://physionet.org/content/sleep-edfx/1.0.0/), SC4001 and SC4012, which a person had
staged. From half an hour before they fell asleep to half an hour after they woke up:

| | SC4001 | SC4012 |
|---|---:|---:|
| Half minutes | 841 | 1,186 |
| The same stage as the person | 79% | 81% |
| Cohen's kappa | 0.72 | 0.72 |
| Awake, N1, N2, N3, REM | 90, 34, 86, 87, 50% | 88, 52, 77, 99, 93% |
| Where it is at least 80% sure: how many, and the same stage | 54%, of which 93% | 62%, of which 91% |

So let people look at N1, at REM, and at what it is less sure of. These EEGs are from the forehead
(Fpz-Cz), and YASA learned from the middle of the head, where it can be better. A day of 22 hours took
20 seconds at the first time and 8 at the second, on an Apple M1 Max.

### Let people talk with your function

With `makes="reply"`, a function answers messages in [conversations with
models](projects.md#conversations-with-models). It gets the messages so far, as dicts with `role` and
`content`, and returns its answer. If it yields the answer in pieces, people can read along:

```python
import openannotate as oa


def support_bot(messages):
    if "refund" in messages[-1]["content"].lower():
        yield "I cannot promise a refund. "
        yield "I can open a claim for you."
    else:
        yield f"I have read {len(messages)} messages. What can I do for you?"


oa.serve(support_bot, takes="chat", makes="reply", port=8009)
```

### Let your model learn along

Give `oa.serve` a second function, and your model gets the items people finish with their final
labels, a few at a time. This one learns with scikit-learn whether a message is spam. The project
has a yes or no question with the id `spam`:

```python
import openannotate as oa
from sklearn.feature_extraction.text import HashingVectorizer
from sklearn.linear_model import SGDClassifier

words, model = HashingVectorizer(), SGDClassifier(loss="log_loss")


def spam(text):
    if hasattr(model, "classes_"):  # it has learned something
        [[no, yes]] = model.predict_proba(words.transform([text]))
        return oa.answer("spam", bool(yes > no), confidence=max(yes, no))


def remember(examples):
    answers = [e.answers["spam"] for e in examples]
    model.partial_fit(words.transform([e.item for e in examples]), answers, classes=[False, True])


oa.serve(spam, takes="text", learn=remember, port=8009)
```

Connect it as above, then open **Models** in the project and switch on **… learns along**, or call
`project.teach("spam")` if you connected it with that name. It first gets everything people have finished so far. After it got a fifth
more than the last time, it is asked about up to 1,000 open items again.

An example has the `item` in the same form as the first function gets it, its `labels`, and its
`answers` by question. Your server keeps what it learned. If it was started anew, switch **learns
along** off and on, and it gets everything again.

## Medical images: organs, and outlines from clicks

| You want | Use | May you use it for work? | Start it |
|---|---|---|---|
| Organs, bones and vessels in every CT or MR | TotalSegmentator | Yes, Apache-2.0. Tasks of it that need another license are left out | `just up --organs` |
| One lesion on all slices, from clicks | nnInteractive 2.0 | Not for commercial work: its weights are CC BY-NC-SA 4.0 | [By hand](../services/ml/README.md#outlines-in-3d-from-clicks) |
| The same under an open license | SAM-Med3D turbo | Yes, Apache-2.0. It is weaker, and not for small things | [By hand](../services/ml/README.md#outlines-in-3d-from-clicks) |
| One slice at a time | [Smart select](#select-with-a-click) | Yes | Nothing, it runs in the browser |

None of them is a medical device. What they make are labels for people to correct.

### Organs before anybody opens the scan

`just up --organs` starts a server around
[TotalSegmentator](https://github.com/wasserthal/TotalSegmentator) in a container of its own, or on
a Mac beside Docker, and connects it. It knows 345 names, from the liver and both kidneys to single
vertebrae, ribs, muscles and teeth.

1. Open **Models** in the project. The model shows what it calls each of your classes: **Left
   kidney** is *kidney left*, and **Kidneys** is the left and the right one. Correct what is wrong.
   Classes that it does not know, such as a lesion, stay for people.
2. Press the button that labels all scans. The run goes on in the background, one scan at a time,
   and leaves out what somebody works on or has finished.
3. People open a scan with the outlines already in it and go through the slices. <kbd>Enter</kbd> or
   the button **All are right** takes them, and a correction on one slice changes that slice only.
   Slices that the model made are hollow in the bar beside the picture.

The first scan waits for the download of the model, 135 MB, or 1.2 GB for the finer one.

On an Apple M1 Max that was busy with other work, for CTs of the abdomen with 82 and 88 slices of
512 x 512:

| | Everything it knows | Liver, spleen, kidneys, gallbladder, stomach and pancreas | Memory |
|---|---|---|---|
| In steps of 3 mm, the default without an NVIDIA card | 51 and 52 seconds | the same | 7 GB |
| In steps of 1.5 mm, the default with one | 3.7 and 3.8 minutes | 55 seconds | 7 and 8 GB |
| 3 mm on the processor only | 2.3 minutes | the same | 20 GB |

`OA_ORGANS_MM=1.5` or `3` in `.env` chooses. We have not measured it on an NVIDIA card. This is how
much its outlines overlap with those of the people who made the public data set
[AMOS](https://doi.org/10.5281/zenodo.7262581) (CC BY 4.0), as Dice, where 1 is the same:

| Scan amos_0202 | 3 mm | 1.5 mm |
|---|---|---|
| Liver | 0.97 | 0.98 |
| Spleen | 0.96 | 0.96 |
| Right, left kidney | 0.94, 0.96 | 0.95, 0.96 |
| Stomach | 0.94 | 0.95 |
| Pancreas | 0.92 | 0.92 |
| Aorta | 0.94 | 0.95 |
| Esophagus | 0.84 | 0.87 |
| Gallbladder | 0.75 | 0.90 |
| Duodenum | 0.77 | 0.77 |
| Right, left adrenal gland | 0.61, 0.78 | 0.79, 0.82 |

One scan says little about yours: in amos_0013 the esophagus came to 0.28 and 0.44. Let people finish
a few scans, and **Models** shows how often they agree. Small organs need the finer steps.

### A lesion from a few clicks

With such a model connected, <kbd>W</kbd> in the editor outlines in three dimensions: click into the
lesion, and its outline appears on all slices. Click where it is wrong, and take it with
<kbd>Enter</kbd>. [Medical images](labeling/medical-images.md#outline-a-lesion-with-a-few-clicks)
shows the keys. Without one, <kbd>W</kbd> outlines the slice that you see.

The model keeps the scan open while somebody works on it, so only the first click waits for it to
look at the scan. On an Apple M1 Max, SAM-Med3D answered the first click after 2 seconds and the next
ones after half a second. Three clicks into a cyst of 92 ml on a kidney, in a
[public CT](https://doi.org/10.5281/zenodo.10047263) (CC BY 4.0), overlapped to 0.90 with the label
that came with it. It sees 9 cm in each direction from the first click. We have not tried it on
lesions of a few millimeters.

## Train a model on your labels

When people have drawn boxes or outlines on some pictures, one click makes a detector from them. It
runs on your own [model server](#run-the-model-server), and nothing leaves your network.

1. In the project, open **Models**. The page says how many labels there are to learn from, and which
   classes have only a few. Only finished work counts.
2. Click **Train a model**. You can leave the page. It shows how good the model is so far and how
   long it still takes, and ends by itself when the model no longer gets better. **Stop, and keep
   the best so far** ends it sooner.
3. Read the result: how many of the objects it finds in pictures it has not seen, and how often it
   is right, for each class. **What it got wrong** opens its mistakes next to your labels.
4. Click **Label the other pictures**. The model marks everything nobody has started. People
   correct that, and get the pictures it is least sure of first.
5. When there are more finished pictures, click **Train again**. The page shows what they were
   worth, or that the model was checked on too few objects to tell.

![The Models page after a training. The model learned from 595 photos of people and boats at sea, finds 5 of 10 objects in pictures it has not seen, and 7 of 10 it finds are right. A table says the same for swimmers, boats, jet skis and buoys. A button lets it label the other 150 pictures.](images/models-trained.webp)

How the pictures are used:

- **Some are kept aside to check the model**, and no training of the project ever learns from them.
  These are the pictures in the splits `val` and `test` of the last export that has them, or else
  about 15 of 100. The new model and the ones before it answer the same pictures, so their numbers
  can be compared. That ends when you keep something else together, as the pictures are then divided
  in another way. What you finish while a model learns counts from the next training on.
- **Pictures that look alike**, such as the frames of one video, make the numbers look much better
  than they are, because the model learned from their neighbors. The project in the picture above
  has 700 finished photos from ten videos. Divided photo by photo, its model seemed to find 85 of
  100 objects. Checked on videos that it did not know, it finds 52. For the fair number, choose under
  **Keep together** what such pictures share, for example the video they are from. Then a video is
  either learned or used for checking, and never both. The choice holds for the next trainings too.
  After an export with splits, its choice counts.
- **The page says when a number flatters.** If the dataset has a
  [map](data.md#explore-a-dataset), it compares the pictures for checking with those
  to learn from. When more than 10 of 100 look almost the same as one of them, that stands below the
  result, and one click trains again with each video kept together. See
  [how that works for exports](data.md#keep-videos-patients-or-folders-together).
- **Crowds** are neither right nor wrong. A picture where somebody said that not all objects of a
  class are marked says nothing about the others of that class. A finished picture without objects
  teaches that there is nothing.
- With outlines on most objects the model draws outlines, otherwise boxes.

What to expect, measured on two public datasets. The numbers are mAP50, on pictures that were not
used for training. The general model is the one of the model server that finds objects by the names
of the classes:

| | General model | Trained on 100 | on 300 | on 1,000 |
|---|---|---|---|---|
| Parts of document pages, 11 classes (DocLayNet) | 5% | 34% | 40% | 50% |
| People and boats from drones, 5 classes (SeaDronesSee) | 31% | 31% | 49% | 46% |
| The same, only videos the model did not know | 28% | 26% | 41% | 36% |

So a model of your own is worth most where the general one does not know your things. Where it does,
a hundred pictures are not enough to beat it. And more of the same does not help: the 1,000 photos
from drones come from the same ten videos as the 300. That training was also ended at 1,000 of
1,850 steps.

These trainings took 5 to 20 minutes on an Apple M1 Max. Small objects take longer, because the model
then looks at larger pictures. In Docker on the same laptop, where there is no graphics card, 52
document pages would have taken about three and a half hours. No NVIDIA card has been measured.

Whoever may manage the project can train, stop and download. The audit log says who trained which
model, on how many labels and which version of the label schema, and when. In **Settings**,
**Models** the model is listed like any other, and deleting it there deletes its files, as long as
the model server is connected.

### Take the model with you

**Download** under **Use it elsewhere** gives a ZIP that needs nothing of OpenAnnotate. Every earlier
model has the same button on its line under **Make it better**:

| File | What it is |
|---|---|
| `model.onnx` | The model. It runs with ONNX Runtime on Linux, Windows and Mac |
| `model.json` | The classes, the size of the pictures it looks at, and how sure it should be |
| `find.py` | A short program that prepares a picture, asks the model and prints what it found |
| `README.md` | How to run it, what it was trained on, and how good it was |

```bash
pip install onnxruntime numpy pillow
python find.py photo.jpg
```

### Ask it from your own program

**Show the code** has the address of the model, and a command to copy. Send a picture, get back what
is in it. It needs an [API key](api.md):

```bash
curl https://annotate.example.com/api/v1/models/MODEL_ID/find \
  -H "Authorization: Bearer $OPENANNOTATE_API_KEY" \
  --data-binary @photo.jpg
```

```json
{"width": 1920, "height": 1080, "objects": [
  {"class": "Boat", "confidence": 0.91, "box": [412.0, 230.5, 96.2, 41.8], "outline": null}
]}
```

The model runs on your model server. The picture is not kept.

## Speech as text

Connect the [model server](#run-the-model-server), and choose **Get suggestions** in a project with
recordings or videos that has a class for stretches of time. Each recording then has segments with
what is said and who says it, and every word has its time. People
[correct that](labeling/audio.md#start-from-what-a-model-heard) in the editor.

- **Each person has a microphone**, such as the two sides of a call: every channel is heard by
  itself. Two who speak at once both keep their words.
- **One microphone for all**: voices are told apart by how they sound.
- **Who it is** decides a person. With classes such as Agent and Customer, each voice waits for a
  name, and a task cannot be submitted before. Where the heading of the speakers says **Its classes only
  tell things apart**, as in the template **Speech transcription with speakers**, they are numbered at
  once.

What to expect, measured on real recordings. Of 100 words in two doctor's calls, 11 were wrong,
missing or too much, with every "uh" and "um" counted, and in three meetings with one microphone
24. Nine of ten words begin within a twentieth of a second of where people heard them. Telling voices
apart was wrong for 15% of the speech in talk shows and debates, and for 20% in meetings, mostly
because speech was missed where people talk at the same time. It gets worse with many people who each
say little. On a busy laptop (Apple M1 Max), 17 minutes of calls took 90 seconds, and 31 minutes of
meetings with one microphone, where voices have to be told apart, five minutes.

14 languages are written down word for word, and all others that Whisper knows as Whisper writes them,
without hesitations and with less exact times. [The page of the
model server](../services/ml/README.md#speech) has the languages, all numbers, and a larger model for
a machine with more memory, which gets 18 of 100 words wrong in the meetings.

## Run the model server

It comes with OpenAnnotate and has open models for pictures, video, texts, sound and documents:

| It does | With |
|---|---|
| Outlines from a click or box, one object of any kind followed through a video | SAM 2.1 |
| Boxes from any names of classes, also those that the built-in finder does not know, and the same followed through videos | LLMDet |
| [What a sentence describes](#sentences), when you start it with `--phrases` | Falcon Perception |
| [Models trained on your own labels](#train-a-model-on-your-labels) | RF-DETR |
| [Speech as text, when each word is said, and who speaks](#speech-as-text) | Cohere Transcribe 2.0, Whisper, and for voices pyannote segmentation 3.0 and ReDimNet2 |
| [Names in texts and chats](#mark-names-in-texts-before-anybody-reads-them) | GLiNER2.5 |
| Text in pictures and PDF pages, and the words of scans | PP-OCR |
| [Blocks of pages and their order](labeling/documents.md#from-pages-to-text) | PP-DocLayoutV4 |
| Tables with their rows, columns and cells, formulas, and text in the blocks of pages, if you [switch it on](../services/ml/README.md#reading-pages) | PaddleOCR-VL |
| [Sounds by any words, and animals by their names](#find-sounds-by-name) | PE-A-Frame, BirdNET+ |
| Search by meaning | SigLIP 2 |

If you have accepted the license of SAM 3 and have its weights, there is an
[example](../services/ml/README.md#sam-3-if-you-have-its-weights) that connects it. It then finds
things by name and by example with outlines. SAM 3 is not part of OpenAnnotate.

`just up --models` [starts and connects it](#start-the-models). [Its page](../services/ml/README.md)
says how to start it by hand, what each model needs, and how long answers take. Then connect
**OpenAnnotate model server** with its address, `http://localhost:8090` if it runs on the same
machine.

**On a Mac, it runs beside Docker and not in it**, because Docker has no access to the graphics card,
and a training that takes minutes would take hours. If you start it by hand and the app runs in
Docker, connect `http://host.docker.internal:8090`.

Models fetch files from OpenAnnotate. If yours cannot reach its public address, or runs on another
machine than the app in Docker, set `OA_INTERNAL_URL` to an address that it reaches. When that is a
private address, name its host in `OA_ML_ALLOWED_HOSTS` on the model server.

### Find sounds by name

Two models find sounds in recordings. They are off at first. Name them in `.env`, or in `models.env`
of the Helm chart, and start the model server again. It downloads them by itself.

```bash
OA_ML_HEAR=pe-a-frame-base    # sounds by any words, 2.2 GB
OA_ML_ANIMALS=birdnet-v3.0    # animals by their names, 80 MB
```

Then let it label a project of recordings on the **Models** page, as with pictures. What it finds are
suggestions from when to when. They have no frequencies, so a box reaches from the bottom to the
top until somebody makes it lower. Calls that follow each other closely are one suggestion: a bird
that sang for a minute and a half was one box of that length.

- **PE-A-Frame** looks for the names of your classes, whatever they are: "Dog", "door closing",
  "bird". Give a class words for models when its name alone does not say what it sounds like. It tells
  that a bird sings, and not which.
- **BirdNET+ V3.0** knows 11,709 animals, most of them birds. Name a class in Latin, in English or in
  one of 30 other languages: "Turdus merula", "Amsel" and "Blackbird (Turdus merula)" are the same.
  It listens to three seconds at a time, and hears nothing above 16 kHz, so no bats.

With both, names that BirdNET+ knows go to it and the others to PE-A-Frame.

What to expect, from a confidence of 0.3, with recordings that people had labeled:

| Recordings | Looked for with | Found | Right |
|---|---|---|---|
| An hour of a forest at dawn, 1,919 calls of 9 kinds of birds | BirdNET+, by species | 90% of the calls | 94% of the suggestions |
| The same hour | PE-A-Frame, "bird" | 99% of the seconds with a bird | 92% |
| 54 minutes in rooms, 13 kinds of sounds | PE-A-Frame, phrases such as "a door opens or closes" | 84% of the seconds with the sound | 62% |

In the rooms, "a man is speaking" and "a woman is speaking" were right 87% of the time. What it took
for music was nearly always somebody who played an instrument. Short and quiet sounds are its weak
side: it found 17% of the seconds with footsteps, and 26% of those with a door. Nor does it tell
birds apart, whatever species you name.

An hour of recording took 5 minutes with BirdNET+ on the processor of a busy M1 Max, and 5 to 6 with
PE-A-Frame on its graphics card.
