# Moving in: bringing over what you have

After this page you have a project from another tool here, with its items, its label schema and the
labels people made.

You need to be allowed to create projects, data and label schemas. Owners, administrators and
managers are.

## The short way

What another tool gave you can also be dropped on **Home** or **Projects**, as a folder, a file or a
ZIP: pictures with labels as COCO, YOLO, Pascal VOC, LabelMe, VIA, masks or a table, such as those
from Roboflow, texts with labels as brat, spaCy or GLiNER, recordings with subtitles or transcripts
of Whisper, a speech service, ELAN or a table, and whole projects. That takes you to step 4.

1. Open **Projects**, **Import**, and choose where your labels are now.
2. Get the export out of that tool. The page lists the steps, and so do the sections below.
3. Drop the file or the folder. Several at once are fine, also as a ZIP. A folder with exports of
   several projects asks which one comes first, because each becomes a project of its own.
4. Look at what it becomes. Nothing has been made yet.
5. Click **Create project**.

![The preview of a Label Studio export: the number of items and labels, the name of the project, what is still to label, the classes with their colors and how often they were used, and the beginnings of the first texts.](images/moving-label-studio.webp)

In the preview you can:

- **Rename** classes, questions and answers, such as those that are only a number in the file. Change
  colors, or leave some out.
- **Add files** that are missing. The labels often name pictures that are not in the export. An item
  whose file does not come along is left out, with its labels.
- Say **what is still to label**: the items without labels, nothing, or all items. With **All,
  starting from these labels**, nothing is finished, and people correct what is there. This is chosen
  at first when the labels are a layer of a map. A picture that COCO, YOLO or VOC files list with no
  labels, while others have some, was checked and is finished otherwise.
- Say **who labeled**. Each person in the file has a choice beside their name: a member, or **Not a
  member**. Members who labeled are added to the project.
- Read **What is changed or left out**. It lists what has no place here, and which keys choose the
  classes now.

To add labels to items that are here already, use [Import labels](data.md#import-labels) instead.

## What comes along

| | |
|---|---|
| Items | Texts and chats from the export itself. Files that you drop with it. Files on the web or in a bucket stay at their addresses |
| Label schema | From the setup if the export has it, else from the labels themselves. Then check the names and kinds |
| Labels of people | Become finished tasks |
| Who labeled | Kept from Label Studio, Argilla, Prodigy, doccano, Labelbox and OpenAnnotate, also when several people labeled the same item |
| Tasks that people skipped | Stay skipped, with who skipped them and when, from Label Studio, Labelbox and OpenAnnotate. When somebody else labeled the task, the labels count |
| Predictions of models | Become suggestions, for items that nobody labeled. The preview counts those that are left out |
| Metadata | Come along |

Accounts, assignments and comments do not come along, whatever the tool.

**People** are found by their email address, and you can say in the preview which member somebody is.
Everybody else stays a name: it is shown with the labels and in the agreement, takes no seat and
cannot sign in. When somebody joins with the address that is such a name, the labels become theirs,
and for other names you can say it later under **Settings**, **People** of the project, which adds
them to it. Later files are credited to the same members.

Files in a bucket that is not [connected](data.md#use-files-in-a-bucket) cannot be opened, and
neither can files on the web that open only for people who are signed in. The preview says so.
Connect the bucket first, or drop the files with the labels.

The formats were built from the public documentation of the tools and tried with small files made
after it, not with exports of every version. If something of yours is not read, the preview is where
you see it.

## Label Studio

1. In the project, click **Export**, choose **JSON**, and click **Export** again
   ([documentation](https://labelstud.io/guide/export)). Not JSON-MIN, which leaves out how labels
   belong together.
2. Open **Settings**, **Labeling Interface**, **Code**, copy the configuration, and paste it into
   **Labeling configuration** here. It has the names and colors of all labels.
3. The JSON has no pictures. If they were uploaded to Label Studio, take them from its data
   directory (the option `--data-dir`) and drop them too.
4. This JSON has only the numbers of predictions. To bring them along as suggestions, make a
   [snapshot](https://api.labelstud.io/api-reference/api-reference/projects/exports/create) through
   the API of Label Studio instead, with `"predictions": {"only_id": false}` in its
   `serialization_options`.

| Comes along | Does not |
|---|---|
| Boxes, outlines, masks, key points, labels on text, sound and time series, relations, choices, ratings, texts, comparisons | Labels on HTML pages |
| Ellipses, as outlines | Shapes on pictures that were turned while labeling |
| The newest prediction of a task that nobody labeled, as suggestions | Shapes on pages after the first |
| | Earlier predictions, and those of tasks that people labeled |

If several people annotated a task, all their annotations come along. The one marked as ground truth
is final, else the one closest to the others. The JSON names people only by number, as in "User 7",
so choose in the preview who they are.

Headings of the labeling configuration become the instructions of the project, except those that
are the title of a question.

## Argilla

1. Save the dataset with its settings and pack it
   ([documentation](https://docs.argilla.io/latest/how_to_guides/import_export/)):

   ```python
   import shutil

   dataset = client.datasets(name="my-dataset", workspace="my-workspace")
   dataset.to_disk("argilla-export")
   shutil.make_archive("argilla-export", "zip", "argilla-export")
   ```

2. Drop `argilla-export.zip`.

Questions with their titles and scales, guidelines, metadata and responses come along, with what
each person answered. Suggestions come along for records that nobody answered. People are ids here,
because the export has no names. Only texts and chats are read, not pictures. Argilla exports
rankings without the ranks, so these are left out. It also does not say which answers were drafts or
discarded, so all of them count.

## doccano

1. On the page **Dataset**, open **Action**, **Export Dataset**.
2. Choose **JSONL**, click **Export**, and drop the file
   ([documentation](https://doccano.github.io/doccano/tutorial/)). If people do not share their
   annotations in the project, the ZIP has a file per user, and everybody's labels are kept.

Spans, relations and categories come along. The export has no setup, so classes that were never used
are missing, and colors are new. Add those classes later in the project. Comments are left out.
Old versions such as 1.2 also offer **JSONL(Text label)**. Choose that one there, because their other
JSONL has numbers in place of names.

## Prodigy

```console
prodigy db-out my_dataset > my_dataset.jsonl
```

Drop the file. Spans, relations, audio segments, transcripts, typed answers (`user_input`), choices,
and boxes and outlines on pictures come along ([documentation](https://prodi.gy/docs/recipes)).
Tasks that were rejected or ignored are left out.

When several people labeled the same text in named sessions, all their answers are kept. Labels from
sessions without a name are put together, because the file does not say who made them.

## CVAT

1. In the project, open **Actions**, **Export dataset**, and all of its tasks come in one file. For a
   single task it is **Export task dataset**.
2. Choose **CVAT for image** for pictures and **CVAT for video** for videos. Turn on **Save images**,
   which CVAT Online has in its paid plans only, and click **OK**
   ([documentation](https://docs.cvat.ai/docs/dataset_management/export-datasets/)).
3. Download the file from the page **Requests**, and drop it. Without images in it, drop their
   folder too. For videos, drop the videos themselves with it.

Boxes, outlines, lines, masks, key points and attributes come along, and ellipses as outlines. Tracks
keep the keyframes that people set. Tags, which are labels on the whole picture, do not come along.

## Labelbox

1. In the project, open **Data Rows**. Click **All** with the number of data rows, then **Export
   data** ([documentation](https://docs.labelbox.com/docs/export-labels)).
2. Click **Select all**, so that the names of people are in it, and then **Export JSON**. Download
   the file under **Notifications**, behind the bell.
3. Drop the file together with the folder of your pictures, recordings or texts. The export has only
   their addresses, and those in Labelbox itself open for nobody else.

| Comes along | Does not |
|---|---|
| Boxes, outlines, lines and points on pictures and videos | Masks. The export has only their addresses, which need an API key of Labelbox. The preview says how many there are |
| Entities in texts and conversations, relations | Labels on pages of documents and on maps |
| Answers about the whole item, about messages, and about parts of a video or recording | Which answer a question belonged to, when it was asked about an answer. It becomes a question of its own |
| Answers about an object, as its attributes | Reviews, comments and the state of the task |
| What each person labeled or skipped | What a model run predicted |

Conversations need their JSON files beside the export. If data rows are in several projects, the one
with the most labels is read, and the preview says which. Export each project by itself to have all.

## Amazon SageMaker Ground Truth

1. In S3, open the output location of the labeling job, and there the folder with the name of the
   job, **manifests**, **output**
   ([documentation](https://docs.aws.amazon.com/sagemaker/latest/dg/sms-data-output.html)).
2. Download `output.manifest`. When one job continued another, take that of the last one. It has the
   labels of all of them.
3. Drop it together with the folder of your pictures, or connect their bucket first. Texts are often
   in the file itself.

| Comes along | Does not |
|---|---|
| Boxes, one or several classes of a picture or text, named entities | Masks. The file has only their addresses in S3. The preview says how many pictures have one |
| The result of a verification job, as an answer | The comments of workers in it |
| The boxes of an adjustment job, in place of those before | Labels of videos and point clouds |
| Labels of automated labeling, as suggestions where no person worked on the item | What each worker said, because the manifest has one result for all |

## COCO, YOLO, Pascal VOC, LabelMe

Under **COCO, YOLO, VOC**, drop the whole folder with labels and pictures.

| Format | It needs | Good to know |
|---|---|---|
| COCO | The JSON files, and the pictures | Boxes, outlines, masks and key points. An annotation with an outline becomes an outline. Results of a model beside them become suggestions. Captions become answers to the question “Caption”, all of a picture in one, with a line for each. In a file that has categories, they are left out |
| YOLO | The folders `images` and `labels`, and `data.yaml` or `classes.txt` with the names of the classes | Without the names, classes are called by their number, and you can rename them. Pictures without a label file count as items without labels, those with an empty one as checked |
| Pascal VOC | The folders `Annotations` and `JPEGImages` | Boxes, with `truncated` and the like as attributes. Pixels are counted from 0 here, from 1 there |
| Masks | The photos and their masks, in two folders or in one, also as two ZIP files. If there is a list of the classes, that too | Each photo with its mask is one item. [Which masks can be read](data.md#masks-as-pictures) |
| LabelMe | One JSON file next to each picture | Boxes, outlines, lines, masks, and circles as outlines. Points are left out |
| VIA (VGG Image Annotator) | The saved project, or the annotations as JSON or CSV, and the pictures | Boxes, outlines, lines and points. Circles and ellipses become outlines. The attribute called class, label, name, type, category or object is the class, else the first one with a choice. The others become attributes, and those of the file become answers |
| Hugging Face image folder | `metadata.jsonl`, `metadata.csv` or `metadata.parquet` with `file_name`, and the pictures | `objects` with `bbox` as x, y, width and height become boxes. A column `label` becomes an answer, other columns become metadata. In an export of OpenAnnotate, with its `README.txt`, every column is an answer. Numbers in place of names stay numbers, which you rename in the preview |
| A folder for each class | Pictures, recordings, videos, PDFs or texts in folders such as `cats` or `train/cats` | The folders are the answers to one question, whose name and answers you can change in the preview. Files outside of such a folder come in without an answer. Folders called like a part, a date or a kind of file, such as `train`, `2026-05-01` or `images`, are no classes |
| Tables of boxes | A CSV, TSV or Excel file, and the pictures | See below |
| Tables of answers | A table that says what each file is, and the files. A table with the texts themselves needs no files | [Which columns are read](data.md#answers-in-tables) |

### Boxes in tables

A table has a row for each box, with the name of the picture, the class, and the box as x, y, width
and height or as two corners. Common spellings of these columns are known, such as `image_id`,
`LabelName` and `x_min`. Without a column for the class, everything is called "Object".

- **Without names in the first line**, the columns are image, x1, y1, x2, y2 and class, as in
  keras-retinanet, and in SKU-110K the width and height of the picture. A row with only the picture
  says that there is nothing in it.
- **One column `bbox`** has x, y, width and height, or two corners when the rows show that it cannot be
  anything else. That takes columns with the width and height of the pictures. The preview says how
  the numbers were read.
- **Shares of the picture** from 0 to 1 are recognized, as in Open Images. Put its table of class
  descriptions in the same folder or ZIP, and codes such as `/m/01yrx` get their names. A group is a
  label with the attribute `crowd`.

Parts such as `train` and `val` do not become splits. They stay in the names of the items, as in
`val/2.jpg`. You choose new parts when you [export](data.md#export-labels).

RTTM, CTM, TextGrid, WebVTT, SRT and NeMo manifests with their recordings go in the same way. So does
CoNLL, whose files are the texts already: a `.conll`, `.tsv` or `.txt` file with a word and its tag on
each line.

## Whisper, speech services, subtitles, ELAN, Common Voice, Raven, BirdNET

Drop the recordings together with one of these under **COCO, YOLO, VOC**, or on **Home**:

- **Whisper, WhisperX, whisper.cpp, Hugging Face, Amazon Transcribe, Deepgram or AssemblyAI**: the JSON
  for each recording, called like it: `call-1.json` or `call-1.wav.json` for `call-1.wav`. The
  transcripts become suggestions, which people correct. Words keep their times.
- **Subtitles, TextGrid, RTTM or CTM**: called like their recordings. RTTM and CTM can also be one file
  that names them.
- **ELAN and Praat**: the `.eaf` and TextGrid files, also under **ELAN and Praat**. Each tier becomes a
  class, which lies in another one as its tier does. See
  [Sentences, words and sounds](labeling/audio.md#sentences-words-and-sounds).
- **A table with transcripts**, such as those of Common Voice and LJ Speech. Its other columns become
  metadata.
- **Raven selection tables**, called like their recordings. Calls become boxes in time and frequency,
  and can go back to Raven with the same numbers.
- **A table with moments**: a file, a start, an end and a label on each line, also from BirdNET,
  AudioSet and Kinetics. Those of BirdNET become suggestions, because they have a confidence.

[Import labels](data.md#transcripts-and-moments-of-recordings) lists the columns that are read.

## brat, spaCy, GLiNER, Hugging Face

Texts with names marked in them go in under **COCO, YOLO, VOC** too:

- **brat**: the folder with the `.txt` and `.ann` files, and `annotation.conf` if you have it, which
  adds classes that nothing is labeled with yet.
- **JSON, JSON Lines or Parquet** of spaCy, NER Annotator, GLiNER, a dataset of the Hugging Face Hub,
  or a program of your own. The texts are in the file. [Import labels](data.md#import-labels) lists
  the shapes that are read. `.spacy` files are not: keep the JSON that they were made from.

Texts whose labels all have a score come from a model, so their labels become suggestions.

## From another OpenAnnotate

Export the project as **OpenAnnotate JSON Lines** with **Include the files**. Then drop the ZIP
under **COCO, YOLO, VOC**. The label schema and all final labels come along.

## Going back

You can leave as you came: [Formats](data.md#formats) lists what each tool can read again.
**OpenAnnotate JSON Lines** keeps everything.

For Label Studio, choose **All tasks** and **What every person and model said**: the JSON then has an
annotation for each person. Invite these people there before you import it, because Label Studio
refuses a file that names somebody who is not a member.

Label Studio has a [comparison](https://labelstud.io/guide/label_studio_compare) of labeling tools
from its own point of view.

Next: [set up the project](projects.md), then [label](labeling.md).
