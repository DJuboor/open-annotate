# Getting started

After this page you have OpenAnnotate running, ten photos labeled with boxes, and a COCO file with
these boxes open in Python. Your own files work the same way.

## 1. Start it

You need Python 3.12 or newer, on a Mac or on Linux:

```bash
pip install openannotate-server
openannotate-server
```

It prepares a database of its own, opens http://localhost:8080 in your browser, and downloads small
models (637 MB) for finding objects, and for finding items by meaning, while you begin. With
[uv](https://docs.astral.sh/uv/), `uvx openannotate-server` does all of it without installing
anything.

- **Your data** is in the folder `openannotate` in your home. `OA_DATA_DIR=./labels` chooses another.
- **Stop it** with <kbd>Ctrl</kbd>+<kbd>C</kbd>. The same command starts it again with everything in it.
- **Another port:** `openannotate-server --port 9000`. If 8080 is in use, it takes the next one.
- **Video and sound** need ffmpeg: `brew install ffmpeg`, or `apt install ffmpeg`.
- **On Windows, or for other people**, run it with Docker: [Running
  OpenAnnotate](../infrastructure/README.md)

Use Chrome or Edge 120, Firefox 132, Safari 17, or anything newer. The app asks for your name, an
email address, a password with at least 10 characters and the name of your organization, one after
the other. Then choose **Create account**. You are now the owner of this installation.

## 2. Try a sample

**Home** offers samples: photos, video, speech, calls of birds, texts, chats, agent runs, invoices,
pages of papers, heartbeats, a robot, point clouds and scans. Click one to add it, or choose **Add 24
sample projects**. The first ones appear on this page within a minute. Point at "Street and harbor" and
choose **Label**.

Five of them have hundreds of items and show what a map does: **Sentences read aloud**, **Everyday
sounds**, **Heart rhythms**, **Questions to a bank** and **Aerial photos**. Open one, then **Explore**
and **Map**. Maps of sound take some minutes after the sample was added, because a model listens to
every recording first.

**Wildlife cameras** has what a real detector found in photos of zebras, wildebeest, gazelles, elephants
and buffalo. Open it, then **Check objects**, to go through that animal by animal.

The instructions of the project open first. Close them with **Start labeling** or <kbd>Esc</kbd>. The
dashed shapes are suggestions of a model. Press <kbd>Enter</kbd> to go through them, correct what is
wrong, then choose **Submit**, and the next photo opens.

When you are done with them, **Projects** has a button that deletes all samples with their data. To
get them later, choose **New project**, then **Sample projects**.

## 3. Add your own files

1. Open **Projects** and choose **New project**.
2. Drop your pictures, or a folder with them, on the page. You can also choose **Add files**, then
   **Choose files** or **Choose a folder**. If you have none at hand, take the ten photos in
   `services/api/openannotate_server/samples/street`.

They become a dataset, which is chosen for the project, and are uploaded while you go on. The right
half shows one of them as people will see it. On a phone, **Add files** begins with **Take photos**
and the **Photo library**.

A dataset can also be filled from a table, a bucket, the Hugging Face Hub or a program. See
[Data](data.md).

## 4. Create a project

A project is the work on some of your data: what to label, who does it, and how it is checked. Each
question has an answer already, so **Create project** works from the first one on.

1. Under **What do you want to label?**, your files are chosen. Choose **Continue**.
2. Under **What should people say about it?**, keep the template **Object detection**.
3. Choose **Remove all** to drop its classes, type `car, bus, person` into the field for classes,
   and press <kbd>Enter</kbd>.
4. Choose **Continue** and call the project `Street photos`. "One person labels each image. A
   reviewer looks at 10% of them." is right for now. Click a part of the sentence to change it.
5. Choose **Create project**.

![Step 2 of a new project: templates on the left, and on the right the editor as people will see it, with a photo and the classes.](images/getting-started-project.webp)

Classes and questions together are the *label schema*. You can change it later, see
[Projects](projects.md#label-schemas).

## 5. Label

Choose **Label** at the top right.

1. Press <kbd>1</kbd>, <kbd>2</kbd> or <kbd>3</kbd> to choose a class.
2. Drag a box around an object, or click two of its corners.
3. When everything is marked, choose **Submit**. A photo without any car, bus or person can be
   submitted empty.

![A photo of a winter street in the editor, with boxes around people and cars. The tools are on the left, the classes with their keys and labels on the right, and what is selected is in the bar below the photo.](images/label-image.webp)

Every change is saved by itself. When nothing is left, the page says **Nothing is left to label**.
Tools and keys of every editor are in [Labeling](labeling.md).

About one task in ten waits for a review now, picked at random, so with ten photos it can be none.
**Home** says so at the top: choose **Review**, look at the boxes, and choose **Accept**. Only
finished tasks are exported unless you ask for more.

## 6. Invite somebody

1. Open **Members** and choose **Invite people**.
2. Type one or more email addresses and keep the role **Annotator**. Your project is chosen under
   **Projects** while it is the only one.
3. Choose **Invite 1 person**. Without a mail server you get a link to send yourself: choose
   **Copy link**. It works for 7 days and only for that address.

Whoever opens the link chooses a name and a password, and finds the project on **Home** as soon as
it has something to label. More photos get there with **Add data** on the overview of the project.

An installation from step 1 can be reached from your own machine only. To try it alone, open the
link in a private window. To let others in, see [Running OpenAnnotate](../infrastructure/README.md).

## 7. Export

1. Open the project and choose **Export**.
2. Choose **COCO JSON** and the split **80 / 20**. The photos come along with **Include the files**.
3. Look at the numbers and at **How it begins**: you see the size of the export, what changes in
   this format, and the beginning of each file.
4. Click **Export COCO JSON**. The button to download the file appears next to it, and stays in the
   list **Earlier exports**.

An item stays in the same part in every later export, also when you add more. For that, each item
is drawn by itself, so small projects can be far from 80 / 20: our ten photos gave 5 and 5.

[Data](data.md) lists all formats and what each one holds.

## 8. Load it in Python

Unpack the file next to your script:

```bash
unzip COCO-JSON.zip -d labels
```

This reads it with nothing but Python:

```python
import json
from pathlib import Path

folder = Path("labels")
coco = json.loads((folder / "annotations/instances_train.json").read_text())
names = {c["id"]: c["name"] for c in coco["categories"]}
files = {i["id"]: folder / "images/train" / i["file_name"] for i in coco["images"]}

for box in coco["annotations"]:
    x, y, width, height = box["bbox"]
    print(files[box["image_id"]], names[box["category_id"]], x, y, width, height)
```

```text
labels/images/train/bus-longfellow-bridge.jpg bus 232.0 138.0 750.0 344.0
labels/images/train/bus-mainz.jpg car 45.0 326.0 103.0 36.0
...
```

Numbers are pixels from the top left corner. In PyTorch, after `pip install torchvision
pycocotools`:

```python
from torchvision.datasets import CocoDetection

train = CocoDetection("labels/images/train", "labels/annotations/instances_train.json")
image, boxes = train[0]
print(len(train), image.size, boxes[0]["bbox"])
```

## Without the browser

A program can fetch the labels, for example every night before training. Create a key under
**Settings**, **API keys**, and install the Python package:

```bash
pip install openannotate-sdk
export OPENANNOTATE_URL=http://localhost:8080
export OPENANNOTATE_API_KEY="paste the key here"
```

```python
import openannotate as oa

project = oa.Client().projects.get("Street photos")
project.export("coco", "training/", splits={"train": 0.8, "val": 0.2}, media=True)

for task in project.tasks("done"):
    print(task.key, [label.class_id for label in task.labels])
```

The export page shows this code for whatever you choose there. More is in [API](api.md).

## What next

- More than one person labels, or the labels have to be right: [Projects](projects.md)
- Let a model do the first draft: [Models](models.md)
- You have labels in another tool: [Moving in](moving.md)
