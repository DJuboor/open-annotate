# Data: getting items and labels in and out

After this page you can fill a dataset from files, tables, a bucket or code, find what you need in
it, and export the finished labels in the format your training code reads.

Items (pictures, texts, chats, recordings) live in **datasets**. A [project](projects.md) takes
items from a dataset and has people label them. The same item can be in several projects, and
deleting a project leaves its dataset alone.

## Add items

Open **Datasets**, choose or create one, and click **Add data**. You can also drop files anywhere on
the page of the dataset. Dropped on **New project**, they become a dataset by themselves. For a table
or an archive you say first what is in it, and then go on with the project.

| Way | Takes |
|---|---|
| Files or folders | Files from your computer, also packed as ZIP, TAR or gzip. On a phone also **Take photos** and the **Photo library** |
| **Table or archive** | Excel, CSV, TSV, JSON Lines, JSON, Parquet, a text file with an item on each line, or a ZIP with files |
| **Storage bucket** | Files that stay in Amazon S3, Google Cloud Storage, Azure or an S3-compatible store |
| **Hugging Face Hub** | Rows of a public dataset |
| **Agent traces** | Logs of OpenTelemetry, LangSmith, Langfuse, OpenAI or Anthropic |
| **Web addresses** | One link to a file on each line |
| **From code** | Shows the lines for the [Python package](api.md) |

These files can be labeled:

| Kind | Files |
|---|---|
| Image | JPEG, HEIC, PNG, WebP, AVIF, TIFF, GIF, JPEG 2000, PSD, TGA and others. GeoTIFF, and slides of a microscope as SVS, NDPI or TIFF, see [Very large pictures](#very-large-pictures) |
| Video, audio | What ffmpeg reads. Needs ffmpeg on the server. Video that browsers cannot play is converted |
| Document | PDF |
| Text | Plain text, Markdown, Word (`.docx`), OpenDocument (`.odt`), web pages (`.html`) and mails (`.eml`), see [Word files, web pages and mails](#word-files-web-pages-and-mails) |
| Medical image | DICOM: CT, MR, PET, X-ray, mammography, ultrasound. NIfTI. See [Medical images](#medical-images) |
| Time series | CSV, TSV, Excel, JSON Lines and Parquet with a row for each moment, EDF, EDF+ and BDF, and the records of PhysioNet (WFDB), see [Measurements over time](#measurements-over-time) |
| Point cloud | PCD, PLY, LAS, LAZ, the `.bin` files of KITTI and nuScenes, and a ZIP with the scans of a [drive](#drives) |

Not possible: SVG (convert it to PNG first), and `.doc`, `.rtf`, `.msg` and `.pptx` (save them as
`.docx` or PDF). A file that cannot be opened stays in the dataset and says why. Find such files with
**Filter**, **State**, **Could not be opened**.

### Files and folders

1. Click **Choose a folder** or **Choose files**.
2. Look at what was understood: how many there are, the first ones as pictures, and what is left out
   and why. Give the files tags if you like, with **Tag them**.
3. Click **Upload**, and leave the tab open until it is done.

- **A table beside the files** that calls them by name, such as `train.csv` beside a folder of photos,
  [says more about them](#tables-about-items). Dropped on **Home** or **New project**, a table with
  an answer for each file makes a project with these answers. Any other table is named with a button
  that opens it, because its rows can be items of their own.
- **Notes**: a README or a license beside other files, and one to three texts among many pictures, are
  left out. Add them alone if you want to label them.
- **Archives**: files in a TAR or gzip file count like those of a folder. Several ZIP files that are
  dropped together go into one dataset. Unpack `.7z`, `.rar` and `.tar.bz2` files first.

If the upload breaks off, choose the same folder again: only what is missing is sent. A file with
the same path and size counts as already here. One with the same path and another size replaces the
old file, and the labels stay.

### Tables

Each row becomes an item. Columns with common names (`text`, `review`, `messages`, `prompt`,
`response_a`, `chosen`, `image_url` and so on) are recognized. Without one, the column with the most
words is taken. Change what each one is under **Becomes** before you import. Everything else is kept
as metadata.

- **The kind of each row**, in a column called like `label`, `category` or `sentiment`, becomes its tag
  too. Several can stand in one cell, with commas, `;` or `|` between them. A new project
  [begins with these tags](projects.md#label-schemas) as suggested answers.
- **No names in the first row**, as in many public datasets: the columns get numbers, and the first
  row is an item like the others. **The first row names the columns** says it otherwise.
- **A message in each row**, with the id of its conversation and who says it: each conversation becomes
  a chat. Exports of support tools often are like this.
- **What a good response does**, in a column called `rubric`, `rubrics` or `criteria`: every prompt
  brings a list of its own, and people [judge each response by it](labeling/chats.md#what-an-answer-has-to-do),
  see [below](#criteria-for-each-prompt).
- **A text file** (`.txt`) without empty lines: each line is an item. **This is one text** makes one
  of the whole file.
- **A list of words** in `tokens`, `words` or `tokenized_text` becomes a text with a space between them.

A row with an `id` can be sent again to change it, and the `id` is the name of the item. Any other
column can give the names when it becomes **Name of the item**. Without one, an item is called by the
first words of its text and a short code, and its content is its identity: the same row is the same
item, and an edited row is a new one. Rows that repeat a text become one item with it. An `id` that
came before in the same file is an error, and the first row with it stays. A CSV may use commas,
semicolons, tabs or `|`. A JSON file that is one long list may have at most 256 MB; use JSON Lines
for more.

**Several tables** can come together: dropped at once, in a folder or a ZIP, or as the sheets of a
workbook (`.xlsx`, `.xls` or `.ods`). The largest one with something to label says which column that
is, and all others that have it are read with it, such as `train.csv` and `test.csv`. What each is
called becomes the folder of its items, as in `test/17`, but not for the parts of one table. The page
names the tables that are read and those that are left out. Tables may be compressed, such as
`reviews.csv.gz`, and a title above a table does no harm: the columns are named by the first row with
more than one cell.

A row with `prompt`, `video_a` and `video_b` becomes a comparison of two videos. A row with one
video and a prompt becomes a video that has the prompt as metadata. The videos can be addresses, or
files in a ZIP with the table.

In a ZIP with files, each file becomes an item. ZIPs with a password are refused. When the export of
another tool is given to a project this way, its pictures are added first, and **Import labels** then
opens with the same file.

### Criteria for each prompt

Rows as they are in HealthBench and in Rubrics as Rewards can come in unchanged:

```json
{"prompt": "How long can I keep cooked rice?",
 "responses": ["Three to four days in the fridge.", "As long as it smells fine."],
 "rubric": [
   {"criterion": "Says that it keeps for three to four days", "points": 5, "tags": ["Correct"]},
   {"criterion": "Says that smelling it is enough", "points": -4, "tags": ["Harm"]}]}
```

A criterion can also be a text alone, or have a `title`, a `description` and a `weight`. Those with the
same first tag stand together. Below zero, a criterion counts against a response that meets it.

Choose the template **Rubric of each prompt** for the project. People see which criteria count against
a response, but not how many points each is worth, so that points do not steer them. In the designer,
**Show what each one counts, and the score** shows them. In other projects with such data, the
criteria stand beside the conversation to read.

When nobody has written such criteria yet, people can do it here, see
[Rubrics for your prompts](projects.md#rubrics-for-your-prompts). Once somebody has graded an item by
its criteria, they no longer change: an import with others for it is refused, and says so.

**Verdicts that exist already**, such as the graded rows of HealthBench with `criteria_met` and
`explanation`, come in with **Import labels**. A row is found by its prompt and its response, and a
criterion by its words. What is about a criterion or a response that the item does not have is left
out, and the import says how many labels that were.

To bring in what a model said, or to read answers from an export: an answer is about
`responses/1/criteria/c2`. Responses without an `id` are called 1, 2 and so on, and criteria c1, c2 and
so on.

### Tables about items

A table can also say more about items that are here, such as where each photo was taken. One column
has their names, as key or as file name, with or without folder and ending. The others become
[metadata](#describe-items-with-tags-and-metadata), and the column with the kind of each row becomes
tags. No items are added.

```csv
image_id,species,weather,lux
0002,fox,rain,200
0004,deer,sun,9000
```

Drop it on the dataset. The page says how many items the table is about, and for how many rows there
is none. If the rows are items of their own, turn off **Each row describes an item that is here**.
Import a corrected table again and the new values replace the old ones; tags are only added. When
several rows are about one item, such as a row for each box, what differs between them is left out.

It also works with a table that comes along with the files, in a folder, a ZIP or a bucket. Up to 20
such tables are read.

### Word files, web pages and mails

People label the words of these files, without their looks. Each paragraph is a line. A row of a
table is one too, with a tab between its cells. Notes stand at the end. Scripts, comments, deleted
changes, attachments, and the headers and footers of pages are left out. A mail begins with its
subject, sender, recipient and date. Its plain text is taken, or its HTML if it has no other. The
positions of labels count the characters of this text, which exports contain. To label a document as
it looks, save it as PDF.

### Very large pictures

Mosaics from drones and satellites, slides of a microscope, and scans of maps, paintings and circuit
boards can be up to 40 gigapixels and 400,000 pixels a side. Drop the file like any other. From 25
megapixels on, and for maps from 4,000 pixels a side on, the server makes a copy in small squares, so
that the [editor](labeling/images.md#very-large-pictures) loads only what is on the screen, as sharp
as in the file. That takes a minute or two for a gigapixel, and about as much space again as the
file.

- **Kinds**: TIFF and BigTIFF of any size, also as GeoTIFF, Aperio SVS and Hamamatsu NDPI. PNG of any
  size. JPEG up to 1,000 megapixels, and 300 when it is progressive. All others, such as JP2, up to
  500 megapixels. A picture that is too large says how to save it as a TIFF in tiles.
- **Where it is**: the place that a GeoTIFF gives is kept as the metadata `crs` and `transform`, and
  the size of a pixel of a slide in micrometers as `microns_per_pixel`. The editor measures with them.
- **Files of more than 2 GB** can stay in [a bucket](#use-files-in-a-bucket). For those too,
  whoever runs the installation sets `OA_MAX_UPLOAD_MB` to what the largest file needs.

Bring outlines that you have, and take the labels to QGIS or QuPath, as [GeoJSON](#formats).

One picture is one task. **To share it among several people**, or to train a model with pictures of a
usual size, cut it into pieces: select it in **Explore**, choose **More**, then **Cut into pieces**,
and about how many pixels a side of a piece has. Each piece is a picture of its own in the same
dataset, with a task of its own.

- Labels go along and are cut at the edges, also when you bring them with the picture. Pieces of a
  finished picture are finished too. If there is more to label, open them again under **More**.
- A piece of a map knows its place, so sizes in meters and GeoJSON stay right. A piece of a slide
  keeps its size of a pixel. The metadata `cut_from` and `cut_at` say which picture it is from, and
  the column and row at which it begins.
- Pieces are PNG, or JPEG where the picture is one, in the colors that the editor shows. TIFF with 16
  bits becomes 8 bits.
- The whole picture leaves the project and stays in the dataset. Other projects keep it.
- A picture that somebody else has open, that waits for a reviewer, or that is a known answer stays
  whole, and the page says so.

### Drives

A ZIP with the scans of a laser scanner that follow each other is one item, a drive, which people
label [with a time line](labeling/point-clouds.md#drives). ZIP files laid out like KITTI raw, KITTI
odometry (also SemanticKITTI) and Boreas are taken as they are, and [nuScenes](#nuscenes) becomes a
drive for each scene. Otherwise the scans are in the order of their names, and a `drive.json` beside
them says the rest:

```json
{"fps": 10,
 "scans": [{"file": "lidar/0001.pcd",
            "pose": [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]],
            "images": {"front": "camera/0001.jpg"}}],
 "cameras": {"front": [[700, 600, 0, 0], [0, 180, -700, 0], [0, 1, 0, 0]]}}
```

- `pose` leads from the scan into the world, as 3 rows of 4 numbers.
- `images` has a picture for each camera, and `cameras` the 3 × 4 matrix that leads from the scan to
  its pixels. There can be several cameras, each with a name of your choice.
- Everything but `scans` and `file` can be left out. Without poses, boxes stay where they are in the
  scan when the car moves on.

Cameras fire at their own moment, and some have a lens that bends lines. Say so, and boxes lie on the
objects [also at speed](labeling/point-clouds.md#pictures-at-speed):

```json
{"scans": [{"file": "lidar/0001.pcd", "time": 12.5, "pose": [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]],
            "images": {"front": {"file": "camera/0001.jpg", "time": 12.54}},
            "between": [{"file": "sweeps/0001.pcd", "time": 12.55}]}],
 "cameras": {"front": {"matrix": [[700, 0, 600], [0, 700, 180], [0, 0, 1]],
                       "pose": [[0, 0, 1, 1.5], [-1, 0, 0, 0], [0, -1, 0, -0.3]],
                       "lens": "pinhole", "distortion": [-0.3, 0.1, 0, 0, 0]}}}
```

- `time` is in seconds, from any start that is the same for all.
- A picture can have a `pose` too: where the scanner was at its moment. Without one it is worked out
  from the poses and times of the scans around it.
- `matrix` leads from across, down and ahead of the camera to pixels, and `pose` from the camera into
  the scan.
- `lens` is `pinhole`, with four, five or eight numbers as `distortion`, or `fisheye` with four, in the
  order of OpenCV.
- `between` has scans after this one that nobody labels. People can show them to see more of an
  object.

Boreas names its files by their time, so its drives get this without a `drive.json`.

### nuScenes

Import a folder or ZIP in the layout of nuScenes, or a bucket with it, and every scene becomes a
drive. The tables are in `v1.0-trainval`, `v1.0-mini` or the like, with `samples` and `sweeps` beside
them. T4 of TIER IV, with its tables in `annotation`, works as well.

- The samples are the scans that people label, and the sweeps are there as scans in between.
- Every camera comes with its calibration, its times and the poses of the car. Radar is left out.
- A browser packs folders of up to 4 GB. Import more from a bucket: the files stay there. From
  Python, add a ZIP.
- Boxes come in with **Import labels** in a project: give it the same ZIP, or one with only the tables.
  Every object is one track with its attributes and visibility. Instances keep their tokens.

The template **3D driving scene** has the ten classes of the detection benchmark of nuScenes and what it
knows about them. Some categories say more than their class, such as `vehicle.bus.bendy`. To keep that,
give the class a text attribute with the id `category`. nuScenes itself is free for non-commercial use only.

To show a camera picture beside a single scan, add the picture to the same dataset and give the scan
two metadata values: `calib`, the text of its KITTI calibration file, and `image`, the id of the
picture.

### Medical images

Choose the folder of a patient, of a study or of everything, or a ZIP of it. It does not matter how
the files are named or whether they have an ending. Every scan becomes one item: a series of 300
slices is one item with 300 slices, in the order in which they lie in the body. A series with
several phases, echoes or b-values becomes one item for each. What shows nothing, such as reports,
is left out, and you see how much that was.

- **DICOM** is read with the compressions that are common in archives: none, RLE, JPEG, lossless
  JPEG, JPEG-LS and JPEG 2000.
- **NIfTI** files (`.nii`, `.nii.gz`) keep their order of voxels and their affine, and masks go out
  in the same. Files in folders such as `labelsTr` or `segmentations` are masks and not scans. Import
  them [as labels](#masks-on-medical-images).
- Values stay what they are, in Hounsfield units for CT. Nothing is resampled or made smaller.
- When slices are missing or unevenly apart, the item says so.
- **Whole slides** of a microscope are refused as DICOM. Add them as
  [SVS, NDPI or a TIFF in tiles](#very-large-pictures).

**The scans of a patient find each other.** Series of one study, MR sequences of one day and files
numbered as channels for nnU-Net, such as `case_0000.nii.gz` and `case_0001.nii.gz`, lie
[beside each other](labeling/medical-images.md#several-scans-of-a-patient) when one of them is
labeled. Each gets the name of what it is, such as FLAIR or PET, in the metadata as `series_name`.
For data that was added before, press **Find them again** in the settings of the dataset.

#### What happens to the patient's data

**The server takes it out of every DICOM file that is uploaded, before it stores them.** What
stays is a short list of what describes the picture, and everything that is not on it is gone:

| Kept in the file | Removed |
|---|---|
| The pixels and how to read them: size, bits, scale, unit, windows, color tables | Names of patients, physicians and staff, birthdays, sex, age, weight, addresses, phone numbers |
| Where each slice lies: position, direction, spacing, thickness, numbers of slices and phases | Dates and times in all fields |
| How the picture was taken: kind of scan, body part, side and view, voltage, echo and repetition times, field strength, what turns a PET into SUV | Hospital, department, device and its serial number, numbers of orders and visits |
| Maker and model of the scanner, name of the filter | Comments, reports, protocol names, all fields with free text but the two below |
| The ids (UIDs) of the study, the series and each picture, so that results find their way back | Private fields of the makers, and drawings that lie over the picture |

This is so in the browser and for folders that you add with Python. A single DICOM file that a program
sends as an ordinary file through the API is stored first, cleaned within the next moments when it is
processed, and the first version deleted.

Three things are replaced:

- **The number of the patient** becomes a code of eight characters. The same patient has the same
  code in the whole installation, and nobody can get back from the code to the number.
- **The description of the series** and the names of windows lose every word that also is in a name
  or number of the patient, and every date.
- **Folders and files** whose name has a name or number of the patient, or the day of the study, are
  called `patient-` or `study-` and a code. If the file says that names were replaced already, as in
  public collections, folders keep their names.

What this cannot do:

- **Text in the picture itself** is not found, as on ultrasound. An item whose file says that it has
  such text carries a warning. Ultrasound and photographs whose file says nothing about it ask you to
  look for names in the picture.
- **UIDs** stay as they are. The hospital that made them can look them up, and some scanners write the
  day and their serial number into them.
- **A face** can be made from the slices of a head. Remove it before you upload if that matters to you.
- **NIfTI files** have no place for a name but a few words of free text in the header, which are
  emptied. Their file names stay as they are.

Files in [your own bucket](#use-files-in-a-bucket) are never changed. The server reads them, shows
people a copy without any of this, and never the file itself. An export with **Include the files**
has the cleaned ones, also from a bucket.

Metadata you can filter by: the kind of scan, body part, view, series, maker, model, voltage or field
strength, whether contrast was given, slices, spacing, the code of the patient, the name of the series
and `days_since_first_scan`. That counts from the first scan of the patient in the dataset, and the
dates themselves are not kept. Scans that were added before this existed do not have it.

### Measurements over time

A table with a row for each moment is one recording, and each column of numbers is a channel.
OpenAnnotate recognizes such tables when you add files, says so, and takes them the other way, each
row an item, when you ask for it. Tables with fewer than 20 rows, and Excel files of more than 8 MB
(16 MB in a ZIP or a bucket), are taken as lists of items. Of a file that has nothing else to label,
**These are measurements over time** makes a recording.

- **Time** is a column with dates, or with numbers that rise. Seconds, milliseconds, microseconds,
  nanoseconds or seconds since 1970 are told apart by the name of the column, as in `time (ms)`, or
  by the size of the numbers. If no column says it, enter the **Samples a second**, or the rows are
  counted. Other numbers that rise work too, such as a wavelength.
- **Units** come from the names, as in `speed (km/h)`, or from a second line below them.
- **Dates such as 03/04/2026** are read as month and day, unless a number above 12 or dots say
  otherwise. Dates like 2026-03-04 are never mistaken.
- **Gaps and empty cells** stay gaps. Rows must be in the order of their times.
- **One file is one recording.** A table with several recordings one after the other has to be split
  first. Of an Excel file, the first sheet with measurements is read, and the item says which sheets
  were not.
- **PhysioNet:** drop the folder, or the `.hea` file together with the files it names, as in `100.hea`
  and `100.dat`. They become one item, `100.hea`. A long record that is split into segments is one
  item too: drop its folder. Where a segment has no signal, or not all of them, there is a gap. All
  formats of WFDB can be read, also FLAC.

- **EDF files lose who was measured.** As soon as an uploaded EDF, EDF+ or BDF is processed, its
  header is emptied in the way that EDF+ defines: the name, the number and the birth date of the
  patient, the hospital, the technician and the equipment. The day of the recording becomes January
  1, 1985, and the time of day stays. The version that came is deleted. To keep the days, press
  **Keep the day** before you add the files, or switch on **Days of EDF recordings** in the settings
  of the dataset. From code, that is `keep_dates` of a dataset. Files in
  [your own bucket](#use-files-in-a-bucket) are never changed, but nobody sees the original here, and
  exports with **Include the files** have a cleaned copy. Names of files, annotations inside a file
  and the headers of PhysioNet records stay as they are, so look at those yourself.

A file may have up to 2,000 channels and be as large as the server allows, which is 2 GB unless
somebody changed it. The measurements in the original stay as they are. People see a copy that opens
at once however long the recording is. From code:

```python
walks = client.datasets.create("Walks")
walks.add("walks/", modality="series")
kinds = [oa.Class("Walking", "segment"), oa.Class("Stairs", "segment")]
project = client.projects.create("Walks", dataset=walks, schema=kinds, modality="series")
steps = {"S001.csv": [oa.segment("Walking", 1500, 9250.5), oa.segment("Stairs", 9250.5, 12000)]}
project.import_labels(steps, source="step-counter")
```

Labels count milliseconds from the first row, and `channels=["ECG"]` says that one is about some
channels only.

### Hugging Face Hub

Enter the name of the dataset, choose **Part** and **Split**, and say how many rows you want (1,000
unless you change it, at most 1,000,000). This reads the Parquet files that the
[dataset viewer](https://huggingface.co/docs/dataset-viewer/index) of the Hub makes, so it works
only for public datasets that have a viewer. Of very large ones the Hub converts only the first
part. For private or gated datasets, download them and import the Parquet files as a table.

A dataset of [LeRobot](labeling/robots.md#bring-in-a-dataset) is recognized by itself: its episodes come in
with their cameras.

Classes, boxes and answers in the rows arrive as metadata, which you can search and filter by, and
not as labels. Only a tag for each word is left out. To have those tags as labels, download the
Parquet file and drop it on **Home**, or on **Import labels** of a project with these texts.

### From code

```python
import openannotate as oa

client = oa.Client()
reviews = client.datasets.create("Shop reviews")
reviews.add([{"id": "r-1", "text": "Arrived broken.", "metadata": {"shop": "north"}}])
reviews.add("reviews.csv")

photos = client.datasets.create("Field photos")
photos.add("photos/", metadata={"camera": "north"})
```

A folder is read as in the browser: tables beside the files say more about them, and a folder of
nothing but tables is read as one table. The result counts what was `created`, `described` and
`skipped`.

[API and Python](api.md) says how to sign in. `add` also takes data frames of pandas and Hugging
Face datasets, and [Lance tables](#lance-tables).

`reviews.add_huggingface("stanfordnlp/imdb", limit=500).wait()` lets the server read from the
[Hub](#hugging-face-hub). For [a bucket that is connected](#use-files-in-a-bucket), give its name:

```python
cameras = client.datasets.create("Cameras", storage="camera-bucket")
cameras.add_bucket("2026", pattern="*.jpg").wait()
```

## Use files in a bucket

Items from a bucket point to the files there. Nothing is copied, and nothing in the bucket is ever
changed or deleted.

1. Open **Settings**, **Storage**, **Connect a bucket**, and choose the store.
2. Name the bucket, and a folder in it if nothing else should be read.
3. Give it a key that can only list and read. The page shows the exact policy or command for your
   bucket. Click **Connect and check**.
4. Three lines say whether the server can list the files, whether it can read one, and whether your
   browser can load one. If something fails, the page says what to change.
5. In a dataset, choose **Add data**, **Storage bucket**, and click **Use this bucket**. Browse
   to a folder, or name files with a pattern, then click **Add**.

| Store | Rights the key needs |
|---|---|
| Amazon S3 and compatible | `s3:ListBucket` on the bucket, `s3:GetObject` on the files |
| Google Cloud Storage | The role Storage Object Viewer on the bucket |
| Azure Blob Storage | A SAS token with List and Read, or an account key |

The pattern `*.jpg` takes files in every folder, and `day/*/*.jpg` only those two folders down. A
dataset reads from one bucket, which cannot be changed once it has items. New files in the bucket
do not appear by themselves. Add the folder again; what is here already does not come twice.

### Let browsers load the files

Browsers load the files straight from the bucket, which has to allow that for the address of your
OpenAnnotate. If the third check fails, the page shows the rule to add. For S3, open the bucket,
**Permissions**, **Cross-origin resource sharing (CORS)**, **Edit**
([documentation](https://docs.aws.amazon.com/AmazonS3/latest/userguide/enabling-cors-examples.html)):

```json
[{"AllowedOrigins": ["https://labels.example.com"], "AllowedMethods": ["GET", "HEAD"],
  "AllowedHeaders": ["*"], "ExposeHeaders": ["Content-Length", "Content-Range", "ETag"],
  "MaxAgeSeconds": 3600}]
```

For Google Cloud, save this as `cors.json` and run `gcloud storage buckets update gs://my-bucket
--cors-file=cors.json` ([documentation](https://docs.cloud.google.com/storage/docs/using-cors)):

```json
[{"origin": ["https://labels.example.com"], "method": ["GET", "HEAD"], "maxAgeSeconds": 3600,
  "responseHeader": ["Content-Length", "Content-Range", "ETag", "Content-Type", "Range"]}]
```

For Azure, open the storage account, **Settings**, **Resource sharing (CORS)**, **Blob service**,
and enter the same values
([documentation](https://learn.microsoft.com/en-us/rest/api/storageservices/cross-origin-resource-sharing--cors--support-for-the-azure-storage-services)).

If you cannot change the bucket, or browsers cannot reach it, turn on **Send files through this
server**. That is slower. With a SAS token of Azure it is always so, and also for files in Azure
with a space or another special character in their name.

## Describe items with tags and metadata

Tags are words you give items. Metadata are named values, such as `camera: north`. Both can be
filtered by. Select items to use **Add tag** (<kbd>T</kbd>) or, under **More**, **Set metadata**. The
message about it has **Undo** when it was about up to 2,000 items. When you see the items by a tag and
give them another, the message also offers to remove the former one.

A new project can start from the tags: choose **Your tags** beside the templates. They become the
answers to a question, and each item begins with its tag as the suggested answer. If the items are in
a folder for each kind, as in `cats/1.jpg`, the choice is **Your folders**.

Photos bring what the camera wrote into them, where it did: `latitude` and `longitude` in degrees,
`altitude_m` in meters above the sea, `taken_at`, and the `maker` and `model` of the camera. Values
that you give yourself under the same names win. Recordings of AudioMoth and of recorders that write
GUANO, such as those of Wildlife Acoustics, bring the same.

Metadata can also come from a file:

- [a table about the items](#tables-about-items), beside the files or later
- in a ZIP or a bucket, `photo.json` next to `photo.jpg`, with an object of at most 64 KB

People who label do not see metadata, because it could tell them the answer. To show some of it,
such as the prompt of a video, choose it in the project under **Settings**, **How work goes**,
**Shown beside the item**.

## Explore a dataset

A dataset of 100 items or more opens on a map. Similar items lie together, so you see what is in the
data before you label any of it. As soon as those in sight fit, they are shown as pictures, or as
cards with the first words of a text. From further away, each is a point. The panel beside the map
shows typical pictures of each group, the largest first. Smaller datasets open with the items
themselves, and the map is one click away, at the top right.

![The words "boats in the water" in the search field. On the left the photos of harbors that fit best, on the right the map with the places where they lie.](images/data-search.webp)

The names on the map are guesses of the model that made it: a thing that the pictures of a group
show, a sound such as a dog barking, or a phrase that is frequent in its texts and rare in the
others. Voices have numbers. A group where nothing fits well has no name. In a project, the names
are your own classes and answers wherever one of them sets a group apart.

Things can be alike in more than one way, and each way has a map of its own. The switch above the
colors, or <kbd>W</kbd>, takes you from one to the next:

| Map | What lies together | Which data has it |
|---|---|---|
| **Looks** | What looks alike | Images, videos, scans, documents, point clouds |
| **Words** | What is about the same thing | Texts, chats, documents, and recordings and videos in which somebody speaks |
| **Voice** | What the same person says | Recordings and videos in which somebody speaks |
| **Sound** | What sounds alike: speech, music, rain, an engine | Recordings, and videos with sound |
| **Curves** | What runs alike | Time series |

With one way there is one map and no switch.

The points fly to their new places in the same colors, so color by the folder or by an answer on one
map and see on the next whether it holds there too. What you chose, opened, searched and filtered
stays. Recordings in which nobody speaks are not on the maps of voices and words, and the page says
how many those have. The address says which map it is, so you can send it to somebody.

- **Click a group** to see its pictures, and **Choose these** to do something with all of them. The
  group stays open while you draw around a part of it and tag that, then the next part.
  <kbd>Esc</kbd> lets go of what you chose first, then closes the group.
- **Like nothing else**, at the end of the list, has the items that are least like any other. Empty,
  broken or wrong files are often among them.
- **Describe what to look for**, such as "a street at night", and what fits best lights up. Open an
  item and click **Find similar** for others like it. Type the name of an item, or a part of it, and
  the items called that come first. With several maps, the page says what the words were compared
  with, such as what is said or what it sounds like, and below the items on this map it shows what
  fits by another way.
  This compares meanings. To find a word or an amount in texts, chats and PDFs, use the search field
  of the list. A scan without text is found by its name only.
- **Hear what you point at** (<kbd>H</kbd>) plays a recording while the pointer rests on its point,
  and stops when it leaves. Your browser remembers that you switched it on. On a phone, tap a point.
- **Color by** paints the map with what you know about the items: folder, tag, metadata, or what was
  measured in the file, such as brightness. An item with several tags has the color of the rarest
  one, and counts for each of them.
- **Draw around items** (<kbd>L</kbd>) to choose them. **New**, **Add** and **Take out** beside the
  tools say what the next outline does with them. You can also hold <kbd>Shift</kbd> to add, or
  <kbd>Alt</kbd> to take out.

The buttons at the top right switch to photos, in the same groups, or to a list. Texts and chats are
cards that you can read. Recordings play right there, and show how the speech in them begins, or
else their shape: click into it to go to a place. <kbd>Space</kbd> plays and pauses. In photos and
lists the arrow keys go from item to item, <kbd>Enter</kbd> opens one and <kbd>X</kbd> selects it.
An item opens as large as the window, with the labels it has in each project. On pictures they are
drawn, and you choose whose. Of a recording you read all that is said. A small model wrote it down,
so expect mistakes in it. Under similar items you choose what makes them alike: the voice, the words
or the sound. The arrow keys or a swipe take you to the next one, and <kbd>T</kbd> adds a tag. The
list stays as it is until you close the item.

Photos grouped by a number, such as brightness, begin with the highest. The button beside it, or
<kbd>O</kbd>, turns that round. The list can be ordered by every number too, and by your metadata.

**Filter** narrows all three by kind, tag, project, date, state, any metadata, and what was measured
in the file. The filter is part of the address of the page, so you can send it to somebody. So is
what you chose on the map or among the photos, up to a few hundred items and until the map is made
again.

Select what you found (<kbd>Ctrl</kbd>/<kbd>⌘</kbd> <kbd>A</kbd> takes all in the list) and click
**Send to project**. Items that are in the project already are left out. A new project finds its
items by a tag, which is one that no other item has. If you type one that others have, you see how
many the project would take too.

**Save the list as CSV**, above the list and under **More** for what you selected, gives you a file
for Excel with the names, tags, sizes and metadata.

Datasets of up to 20,000 items get their map by themselves, about a minute after you add items. For
larger ones, click **Make a map**. Small models that come with OpenAnnotate compare the items; the
ones for pictures, words and sounds understand English best. In the **Settings** of a dataset,
**Search by meaning** says for each way how many items it has and which model reads them. For
pictures, the one of the [model server](models.md#run-the-model-server) is better, and is used
instead when it is connected.

## Remove duplicates

The tab **Duplicates** groups files that are exactly the same, and copies of one picture that are
smaller, compressed again, or a little brighter or darker. In each group one is marked **Stays**: the
one with labels, else the largest, else the oldest. Click another to let that one stay. In a group of
three or more, further clicks let several stay. Then tag or delete the rest, for one group or for all.
What you chose counts in both.

**Keep all** says that the files of a group are no duplicates. The group goes away for everybody, and
**Undo** in the message brings it back. When another file joins such a group later, it is shown again,
and only the new file is meant to go.

After an upload you see how many of its files were there already, also under other names, with a link
to just these groups.

Deleting an item also deletes its tasks and labels, and cannot be undone. Not found: copies that were
cropped, turned or mirrored, and copies of videos.

## Import labels

This is for labels of items that are in a project already. To bring items, labels and setup in one
go, see [Moving in](moving.md).

1. In the project, open **Export**, **Import labels**, and drop the file. The format is recognized,
   and you see how many labels fit.
2. Choose what the labels are:

| Use as | Then |
|---|---|
| **Suggestions** | People see and correct them. Give the name of the model; the same name replaces its earlier ones |
| **Finished labels** | The tasks are done |
| **Everybody's labels** | What each person said is kept apart, and tasks go on as if these people had labeled here: finished, to review, or waiting for more people |
| **Known answers** | The tasks become gold tasks, see [Projects](projects.md#known-answers-gold-tasks) |

3. Check which name in the file belongs to which class or answer here. Names that need a decision
   come first. With **Everybody's labels**, you can also say under **Who labeled** which member
   somebody in the file is. It is remembered for later files, see
   [Moving in](moving.md#what-comes-along).
4. Look at **What changes** and **On your data**, which shows some items with these labels on them.
   Then click **Import … labels**.

Labels find their item by its key, else its address, else its file name. Texts are also found by
what they say, whatever their spaces are. When none of the labels for
an item fit, its task stays as it was, and the page says so.

**Labels that reach beyond the edge of their picture** are cut there, and the page says how many.
Those with nothing in the picture are left out. Boxes that are turned stay whole. To keep all of
them as they are, turn on **Can go beyond the edge of the picture** for the class before you import.
When a whole project moves in, this is turned on for the classes that need it.

**Tracks with a box in every frame** are hard to correct by hand. Choose how many pixels a box may
be off, and most of these positions are left out. The page says how many are kept. From code it is
`pixels_off=2`.

**Results of a model** as COCO or YOLO can go in alone. Image numbers of COCO find files whose names
are that number, so 540502 is `000000540502.jpg`. The numbers of its classes are looked up in the
COCO file that was last brought into the project, else in our own COCO export. Those of YOLO without
a `data.yaml` are the ones of our own YOLO export. The page says which, and you can change it.

**Labels without a name**, such as a mask in white on black, go to the only class of the project, and
answers to a question that it does not have go to its only question. The page says that this is a
guess. With several, you choose.

A file with labels of people and results of a model brings in both with **Finished labels**: the
results become suggestions.

**Captions in the layout of COCO** are answers to a text question. All captions of a picture go into
one answer, with a line for each.

When an import adds the classes of a COCO file, its supercategories become headings, unless all
classes share one.

CoNLL files may have tabs or spaces between columns, and tags with or without prefixes (IOB1, IOB2,
BIOES, BILOU). Columns between the word and the last one are left out. Numbered words can have a
second column of tags, for names inside names. If the text of the item has other spaces than the
file, labels are moved to the same words. If it has other words, they are left out. Text that you
bring in as CoNLL keeps its words, so an export has the same ones.

### Answers in tables

A spreadsheet, a script or a model often has a row for each file, id or text, and says what it is.
Drop it on **Import labels**, or together with the files on **Home**. It can be a CSV, TSV, Excel,
JSON, JSON Lines, Parquet or text file, and a ZIP with several.

- **What a row is about** stands in a column with file names or ids, or is the text itself. Names are
  found with or without folder and ending, so `0002` is `photos/0002.jpg`.
- **The answers** are in the columns called like a question of the project, or as is usual: `label`,
  `category`, `sentiment`, `rating`, `caption` and the like. Where there is none, they are in the
  columns in which a few values come again.
- **A column for each class** with 1 or 0 in it is one question with these classes.
- **Numbers in place of names** are looked up in a `classes.txt` beside the table, or in a JSON file
  such as `{"0": "cat", "1": "dog"}`.
- **Results of a model** become suggestions: shares below 1, or answers with a column such as
  `confidence`. When the truth stands beside them, only the truth is read.
- **Answers of several people**, with a column such as `annotator` or `worker_id`, stay apart. Results
  of Mechanical Turk and Toloka are read as they are.
- **Several rows about one item** give it all of their classes and captions. When an answer comes
  again, people have voted, and the one given most often counts.

`answers.xlsx` from an export of your project can be corrected in Excel and imported again.

**A folder for each class** says the same without a table: drop the folders, as in `cats/1.jpg`, on
**Import labels**. The files are found by their names.

### Masks as pictures

They go in as a file, a folder or a ZIP, as PNG, GIF, BMP, TIFF, WebP or JPEG:

- A picture for each photo whose numbers or colors are classes, as in Pascal VOC, Cityscapes, ADE20K,
  CamVid, CVAT and Roboflow. The names come from `labelmap.txt`, `classes.txt`, `_classes.csv`,
  `class_dict.csv`, `label_colors.txt` or `id2label.json`. Without one, a class is called by its
  number or its color, such as `#800000`, and you say on the page what it is.
- One thing in white on black. It is called like the folder of its masks, so `masks/cat/1.png` is a
  cat, else **Object**.
- A folder for each photo with a mask for each object, as in the Data Science Bowl of 2018.

`cat1.png`, `cat1_mask.png` and `cat1_gtFine_labelIds.png` belong to `cat1.jpg`. Black is no label,
nor is 255, the border in Pascal VOC. All of a class in a photo is one label, unless a second picture
such as those in `SegmentationObject` says which objects are apart. A mask of another size is scaled
when it has the proportions of its photo, and left out when not.

**Names in texts** come in from JSON, JSON Lines and Parquet, in any of these shapes:

| A row has | As in |
|---|---|
| `tokens` or `words`, and `ner_tags`, `ner`, `tags` or `labels` with a tag for each word, written in the ways that CoNLL files have | Datasets on the Hugging Face Hub |
| `text`, and `entities`, `ents`, `spans` or `labels`, each with `start`, `end` and `label`, `type`, `entity` or `entity_group`, or as `[start, end, label]` | spaCy, displaCy, pipelines of Hugging Face, your own programs |
| `[text, {"entities": [[start, end, label]]}]` in place of an object, in a list, on a line each, or in `annotations` beside `classes`. Entries that are `null` are counted and left out | Training data of spaCy, NER Annotator |
| `tokenized_text`, and `ner` with `[first word, last word, label]` | GLiNER |

Places count characters from 0, and `end` is the character after the last one. If a label also names
its words, in `text` or `word`, and they are not at that place, the label is left out and counted. A
score from 0 to 1 becomes the confidence. Tags that are numbers need their names: Parquet files from
the Hub have them, other files have to have the names in place of the numbers.

**brat**: a folder or ZIP with the `.txt` and `.ann` files. Labels, relations and attributes come in,
and `annotation.conf` names the classes. A label in several pieces becomes one, from the first piece
to the last. Events, links to databases and notes are left out and counted.

### Transcripts and moments of recordings

- **Whisper, WhisperX, whisper.cpp**, pipelines of **Hugging Face** with `chunks`, **Amazon Transcribe**,
  **Deepgram** and **AssemblyAI**: the JSON that they write for each recording, called like it:
  `call-1.json` or `call-1.wav.json` for `call-1.wav`. Several go in at once as a folder or a ZIP. Each
  segment becomes a label with its transcript, as a suggestion. The speaker is its class, or `speech`
  where the file names none. A file with only words becomes sentences, by its punctuation and by who
  speaks, or by pauses of a second where it has no punctuation. Words keep their times. One without a time, as
  WhisperX has them for numbers, lies between its neighbors.
- **Tables with transcripts**, as CSV or TSV: a column with the file, such as `file`, `path` or `audio`,
  and one called `transcript`, `transcription`, `sentence` or `text`. Common Voice and LJ Speech are read
  as they are, and so are lines such as `name|transcript`. Each transcript answers a question about the
  whole recording. For LJ Speech that is the text as printed, not the one with numbers in words.
- **Tables with moments**, as CSV or TSV: a file, a start such as `start`, `onset` or `begin_time`, an
  end or a `duration`, and a label such as `label`, `class` or `event`. Times are in seconds. A column with
  a transcript, a speaker or a confidence is read too, and rows with a confidence count as results of a
  model. Tables of Raven, BirdNET, AudioSet and Kinetics need no change.
  AudioSet needs `class_labels_indices.csv` beside its table for the names of its classes.
- **Calls with frequencies**: selection tables of Raven, called like their recordings, as in
  `forest.Table.1.selections.txt` for `forest.wav`, or with a column `Begin File`. Label files of
  Audacity keep the frequencies of a spectral selection. Each row becomes a box in time and frequency,
  and the columns that people added become attributes where a class has them. Results of BirdNET are
  for pieces of 3 seconds, so they stay stretches, with the species as the class and its name in Latin
  as an attribute.
- **ELAN**: the `.eaf` files. Each tier becomes a class, which lies in another one as its tier does, and
  what its annotations say becomes the transcript. Tiers that say one thing about each annotation of
  another, such as a translation, become attributes, and lists of allowed values their options. The file
  names its recording. Annotations without times of their own get those of the annotation that they belong
  to, or an equal share of them.
- **Praat**: TextGrid files, called like their recordings. Tiers of intervals become classes of segments,
  and tiers of points classes of moments.

AudioSet and Kinetics count times in the whole video and call it by its id. Clips that were cut out of
one do not fit: labels that start after the end of a recording are left out and counted.

### Masks on medical images

- **NIfTI**: a ZIP or folder with label maps, laid out as for nnU-Net or the Medical Segmentation
  Decathlon, or with a file for each class, as TotalSegmentator writes them. `dataset.json` gives the
  classes their names.
- **DICOM SEG**: one file, or a ZIP of them. They find their scan by the ids in them, whatever the
  files are called. When one names pictures of several phases, it goes to the phase that has a slice
  at each of its places.

Masks are placed by where they lie in the body, so another order of axes does not matter. If their
voxels have another size than those of the scan, the nearest ones are taken, and the page says so.

For documents, COCO files may have pictures of the pages in any size. A PDF of one page is found by
the name of its picture, `report.png` for `report.pdf`.

From code:

```python
topic = oa.Question("Topic", ["Billing", "Delivery", "Quality"])
project = client.projects.create("Review topics", dataset=reviews, schema=[topic])
labels = {"r-1": oa.answer("Topic", "Quality", confidence=0.9)}
project.import_labels(labels, source="my-model-v3")
```

With `prioritize=True`, people get the items first that the source is least sure of: those with an
answer of low confidence, or with a mark whose confidence is near 0.5. Files and folders work too, as
in `project.import_labels("cars/", source="old", use_as="final")` for a folder of YOLO whose pictures
you added with `dataset.add("cars/")`. The server finds out the format, and the result says it as
`format`. Name another one with `format="yolo"`.

Everybody's labels can come from OpenAnnotate JSON Lines, Label Studio, Argilla, Labelbox, Prodigy,
a ZIP of doccano, or code. Somebody whose address belongs to a member counts as that member; others stay
names that take no seat and cannot sign in. Import a corrected file again and only what changed is
replaced.

```python
rows = [
    {"key": "r-1", "person": "Rater 1", "labels": {"topic": "quality"}},
    {"key": "r-1", "person": "Rater 2", "labels": {"topic": "delivery"}},
]
project.import_labels(rows, source="survey", use_as="everybody")
```

**Time series.** A table of events needs the columns `item`, `class`, `start`, and `end` or
`duration`. Times are in the dates or numbers of the recording itself, and an event without an end is
a moment. Names that other tools use are understood too, such as `onset` and `trial_type` of BIDS.
Beat annotations of PhysioNet (`.atr`) and tables with a label for each row can be imported as well,
and so can the annotations in EDF+ and BDF+ files. They can lie in the recording itself, or in a file
that is called like it.

## Export labels

Open the project, **Export**, and choose a format. They are grouped by what you want to do with the
labels. Beside them you see how many items, marks and answers you get, what the format has no place
for, and how the files begin. Then click **Export …**.

To hand answers to somebody who works in Excel, choose **Get the answers as a table** and give them
`answers.xlsx` from the ZIP file. Its first sheet has a row for each item: the answers about the
whole item in words, the texts of its labels in a column for each class, such as the total of an
invoice, its tags, and the columns the item came with. The second sheet has a row for each answer
about a message or another part, and for each value, marked name and transcript, with its place.

![The export page with formats grouped by purpose and YOLO chosen. Beside it the number of images and labels, the button to export, what changes in this format, and the first lines of a file.](images/data-export.webp)

- **Tasks**: only finished ones, unless you choose otherwise. **Finished on certain days** takes those
  from one day to another. **Changed since** an earlier export takes only the tasks whose final labels
  are newer than it. `README.txt` says which.
- **Classes**: all, or only those that you tick. The others are not in the file and not in its list of
  classes, and neither are relations to them. Items that have none of the ticked ones stay as empty
  ones, because models learn from them too. The page says how many they are.
- **Labels**: the final ones. **What every person and model said** exists in OpenAnnotate JSON Lines
  and for Label Studio. With it, **All tasks** has the skipped ones too, with who skipped them.
- **Split for training**: choose shares, or drag the borders in the bar. An item always lands in the
  same part, also in later exports. With few items the parts are therefore not exactly as large as
  you asked, or even empty. The page shows how many items each one gets.
- **Include the files**: otherwise you get only names and addresses. This is on at first for formats
  that programs train with, such as COCO and YOLO, when this installation stores the files and they
  have at most 1 GB together. HEIC photos come out as JPEG, because few programs that train a model
  can open them.

```python
project.export("openannotate", "labels/", state=["todo", "done"])
project.export("openannotate", "parts/", splits={"train": 0.8, "val": 0.2}, media=True)
```

To fetch only what is new, name a time. Tasks that somebody corrected since then come again:

```python
last = project.exports()[0]
project.export("openannotate", "new/", finished_since=last.created_at)
```

A delivery for one month and some classes, which you name by their ids:

```python
days = {"finished_since": "2026-12-01T00:00:00Z", "finished_until": "2027-01-01T00:00:00Z"}
project.export("coco", "december/", classes=["car", "truck", "bus"], **days)
```

An export never changes, whatever people correct later. So it is the version of your data that a
model was trained on: download it again under **Earlier exports**, where its SHA-256 also stands, or
with `project.exports()`.

### Keep videos, patients or folders together

Frames of one video look almost the same. When some are in `train` and others in `val`, a model is
checked on what it learned, and its score says little about new pictures. People call this data
leakage, and the way out a group split. Under **Split for training**, open **Keep together** and
choose what your items share:

![The export page before and after. Before, a warning says that of 200 images looked at in val, 136 look almost the same as one in train. After each video is kept together, train has 894 images of 6 videos, val 222 images of 2 videos, and the warning is gone.](images/data-keep-together.webp)

- **The same folder**: the part of the name before the last slash.
- **A field of the metadata**, such as the video, the patient or the document that an item is from.
  You see the fields that several items share. [Add metadata](#describe-items-with-tags-and-metadata)
  with the files, or later.

Items without a folder or a value count by themselves. Whole videos are divided so that the parts
come as close to your shares as they can, and each one stays in its part: when more videos come, and
in later exports with the same shares. If one video has most of the images, or there are fewer
videos than parts, the page says so.

**The warning.** If the dataset has a [map](#explore-a-dataset), the page compares up to 200 items
of `val` and `test` with those in `train`. It warns when more than 10 of 100 are almost the same as
one there, and offers what to keep together if that helps. Recordings are compared by voice, so it
also warns when the same people speak in both. No warning is not a promise: time series, scans and
point clouds are not compared, and of more than 10,000 items only that many are looked at.

```python
splits = {"train": 0.8, "val": 0.2}
project.export("coco", "parts/", splits=splits, keep_together="metadata:video")
```

`"folder"` keeps folders together. On the command line it is `--keep-together metadata:video`. The
file `README.txt` in the export says what was kept together.

### Formats

| Format | For | Holds | Loses |
|---|---|---|---|
| OpenAnnotate JSON Lines ⇄ | Everything | Every label, attribute, confidence and the label schema | Nothing |
| Table of answers (Excel, CSV and JSON Lines) ⇄ | Everything | Answers, marked words, transcripts, and shapes whose class has a field for text, as an Excel file. A CSV and a JSON Lines file per question, and the votes where several people answered. [Answers of all kinds of tables](#answers-in-tables) can be imported | Shapes without a text, relations |
| COCO JSON, LVIS JSON ⇄ | Images, documents | Boxes, outlines, masks, key points, attributes, crowds. Each page of a document is an image, and `order` in an annotation is its place in the order of reading | Lines, relations, answers. The box and mask of somebody with key points |
| COCO panoptic ⇄ | Images | Masks and outlines as pictures, crowds. Every pixel in one of them | Boxes, attributes, answers, what is under another label |
| Tables (HTML, CSV and JSON) ⇄ | Documents, images | A page of HTML for each item with its tables, merged cells and headers, a CSV file for each table, and every cell with its place and text as JSON Lines. Tables in any HTML can be imported, see below | All but tables and how they go on, attributes |
| Parts of tables (COCO, as in PubTables-1M) ⇄ | Documents, images | A box for each table, row, column, header and merged cell, to train models that find them. PubTables-1M itself can be imported | Texts, tables that are turned, all but tables |
| YOLO ⇄ | Images | One kind per export: boxes, outlines, poses or rotated boxes | Attributes, answers. Masks become outlines, and boxes too when there are outlines |
| Pascal VOC XML ⇄ | Images | Upright boxes in whole pixels | Shapes other than the box around them, answers |
| Markdown, HTML | Documents | The text of each document in the order of reading: headings, paragraphs, lists, tables and formulas as LaTeX. [How it gets there](labeling/documents.md#from-pages-to-text) | Boxes, other attributes, answers. Pictures are a gap. Headers and footers, unless you want them |
| JSON with every block of a page | Documents | Each block with its box, class, text, attributes and place in the order, and the links between blocks | Answers |
| LabelMe JSON ⇄ | Images | Boxes, outlines, lines, masks | Attributes other than yes or no, answers |
| GeoJSON (QGIS, QuPath) ⇄ | Images | Boxes, outlines, lines, masks and single points, a file for each picture. In degrees when the picture says where it is on the earth, else in pixels | Skeletons with several points, answers |
| PNG masks ⇄ | Images | Masks and outlines as pictures. [Masks of other tools](#masks-as-pictures) can be imported | Boxes, attributes, answers |
| Folder for each class ⇄ | Images, audio, video, documents, text | The files, each in the folder of its answer, as in `train/cat/1.jpg`: for torchvision, Keras, scikit-learn and YOLO classification. An answer is a choice, yes or no, or a grade | All but the first such question. Items without an answer to it |
| Hugging Face image folder ⇄ | Images | Boxes and answers, for `load_dataset` | Attributes. Of other shapes only the box |
| CVAT 1.1 XML ⇄ | Images, video | Boxes, outlines, masks, lines, key points, tracks | Answers |
| Table of boxes ⇄ | Images, video, documents | Boxes, one per row, with a column for each attribute. Tables of other programs and Excel files can be imported, see [Moving in](moving.md#boxes-in-tables) | Answers. Of other shapes only the box |
| MOT Challenge ⇄ | Video | Boxes with tracks, `ignore` and `visibility` | Other attributes, moments, answers. Of other shapes only the box |
| DAVIS and YouTube-VOS masks ⇄ | Video | Masks and outlines with tracks, a picture per frame | Boxes, attributes, moments, answers. What lies under another object |
| ActivityNet ⇄ | Video, time series | Moments with their class. Results of a detector come in as suggestions with a score | Attributes, texts, boxes, answers |
| NIfTI masks ⇄ | Medical images | Masks and outlines as a label map with the shape and affine of the scan. Where labels overlap, also a file for each class | Boxes, lines, attributes, answers |
| Measurements (CSV) | Medical images | A row for each label and reader: diameters, area, volume, values and SUV, and how far readers agree | Attributes, answers |
| DICOM SEG ⇄ | Medical images that came as DICOM | A segment for each label, which refers to the original pictures, with codes of SNOMED CT for common organs | Lines, attributes, answers |
| nuScenes ⇄ | Point clouds | The tables with an instance for each object and a box in every scan, attributes, visibility, poses, calibration. T4 can be imported | Attributes that nuScenes does not know, answers, how a fisheye bends lines |
| ASAM OpenLABEL | Point clouds | Cuboids with their attributes scan by scan, cameras with their lens, poses, as OpenLABEL 1.0.0 | Answers |
| KITTI ⇄ | Point clouds, images | Cuboids and boxes, how much is cut off or hidden | Other attributes, answers, roll and pitch of cuboids |
| Label Studio ⇄ | All but point clouds | Most labels, with the labeling configuration, and what each person said | Marks on pages, which channels a label is about, how strong a preference is, attributes that change in a track |
| doccano ⇄ | Text, chat | Spans, relations, or chosen options | Attributes, other answers. What a project of doccano has no place for |
| Prodigy ⇄ | Text, chat, audio, video | Spans, relations, segments, one question with options | Attributes, all other questions |
| Text labels (JSON) ⇄ | Text, chat | Spans, attributes and relations | Answers |
| CoNLL (IOB2) ⇄ | Text, chat | Spans, one tag per word | Relations, attributes, answers. Of overlapping spans the longest stays |
| spaCy training data ⇄ | Text, chat | Spans, and answers that have options | Relations, attributes, other answers |
| RTTM (speakers) ⇄ | Audio, video | Who speaks when, and which recordings there are (UEM) | Transcripts, attributes, answers |
| ELAN ⇄ | Audio, video | An `.eaf` file for each recording: the tiers that came with it, or one for each class, which lies in another as its class does. Attributes are tiers too, with their options as a list of values | Answers. Moments are 1 ms long |
| Praat TextGrid ⇄ | Audio, video | A tier for each class, of points for moments, and one below it for each attribute and for words with times | Which tier lies in which, answers |
| WebVTT (captions) ⇄ | Audio, video | Segments with transcripts. Those over 84 letters or 7 seconds are divided between words that have times | Times of words, a second text, other attributes, answers |
| SRT (subtitles) ⇄ | Audio, video | The same as WebVTT | The same as WebVTT |
| CTM (timed words) ⇄ | Audio, video | Each word that has a time, and who says it when there are several classes | Segments whose words have no times, attributes, answers |
| Transcripts with words (JSON, as Whisper) ⇄ | Audio, video | A file for each recording: segments with transcripts, a second text, who speaks, and the time of each word | Other attributes, answers |
| Sound events (table) ⇄ | Audio, video | Which sound is when, as in DESED and DCASE. Label files of Audacity and tables of Raven, BirdNET, AudioSet and Kinetics can be imported | Transcripts, attributes, answers |
| Raven selection tables ⇄ | Audio, video | Calls with time and frequencies, to go on in Raven. A table for each recording, with classes and attributes as columns | Relations, answers. Sounds without frequencies get 0 to 24,000 Hz |
| NeMo manifest (speech recognition) ⇄ | Audio, video | Transcripts for training, and the second text as a field of its own, such as `text_as_written` | Times of words, other attributes, answers other than the transcript |
| Table of events ⇄ | Time series | A row for each label, in the dates or numbers of the recording | Answers |
| A label for each row ⇄ | Time series | A Parquet file with as many rows as the recording has, for training | Texts, attributes, answers |
| LeRobot ⇄ | Time series that came from LeRobot | Subtasks at every frame, answers about each episode, and other marks in a file of their own, in the version that came in. [How to use it](labeling/robots.md#train-with-the-result) | Attributes |
| Stages and events | Time series | For a night of sleep: a table with the stage of every part, and one with the onset and duration of every event, in seconds and with the time of day | Answers |
| EDF+ annotations ⇄ | Time series | A file such as `night_labels.edf` with the labels and no signals, for EDFbrowser, MNE and others. Also the notes of EDF+ files | Attributes, answers, which of several channels a label is about |
| WFDB annotations ⇄ | Time series | Files such as `100.atr` beside the record, with the codes of the beats. Times count the frames of the record, as WFDB does, also where a signal has several samples in each. For a recording that was no WFDB record the file says itself how many there are in a second | Texts, attributes, answers. Recordings whose samples are not evenly spaced |
| TRL preference (DPO, reward models) ⇄ | Chat | Pairs of a better and a worse response, and how clear it is. A conversation with models gives one for every message. Every better answer that somebody wrote gives one with the answer it replaces. Pictures of the prompt | Ties, answers that compare nothing, pictures in answers |
| TRL unpaired preference (KTO) ⇄ | Chat | Responses that are good or bad. Pictures of the prompt | Ratings in the middle |
| TRL conversations (SFT) | Chat | Chats with accepted or rewritten responses and messages. A conversation with models is one row, as it went on. Pictures | Responses that nobody accepted, and what follows a bad answer in a conversation |
| TRL stepwise supervision (process reward models) ⇄ | Chat | Yes or no, or a rating, for each step | Steps after one without an answer, results of tools |
| Rubric grades | Chat | Every response with its criteria, points and score. Pictures of the prompt | Answers about anything else |
| HealthBench (prompts with criteria) ⇄ | Chat | Prompts with their criteria, and every response with what it meets, why, and its score | Answers about anything else |
| Rubrics as Rewards | Chat | A question, a reference answer and a rubric with weights | How responses were judged |
| verl prompts with a rubric (reinforcement learning) | Chat | Each prompt with its rubric, and the responses that people graded by it with their scores | Answers about anything else, prompts with pictures |

**Tables of documents.** In HTML, merged cells have `rowspan` and `colspan`, and headers are `th`, so
`pandas.read_html` reads them. CSV has no merged cells. There the text is where such a cell begins and
its other places are empty, so that a sum over a column counts no amount twice. Our own HTML comes
back as the same tables. HTML from elsewhere does not say where a table is, so each gets the whole
picture, or the first page, with rows and columns of the same size. Files find their item by their
name: `report.html` for `report.pdf`. In the COCO files for other programs, a table is its box.

CTM has no segments. When it is imported, words become a segment until the speaker pauses for half a
second. Words without a speaker get the class `speech`.

In COCO files, `iscrowd` is the yes-or-no attribute `crowd`, which our templates have. A label with
it is a group that nobody separated. COCO and the page about models leave such groups out of the
score. LVIS also says which classes were looked for and are not in a picture, and of which not every
one is marked. To keep that, give the label schema two questions with the ids `absent` and
`not_exhaustive` that allow several options, with the classes as options.

⇄ can also be imported. So can Argilla, [Labelbox](moving.md#labelbox), the output manifests of
[SageMaker Ground Truth](moving.md#amazon-sagemaker-ground-truth),
[VIA](moving.md#coco-yolo-pascal-voc-labelme), brat,
[transcripts of Whisper and speech services](#transcripts-and-moments-of-recordings) and tables
of transcripts, which are import only.

**Votes.** For questions that several people answered, **Table of answers** has a second file
`…_votes` with the number of people who gave each answer, and their share. To train on it, choose the
state **In review** as well, or the items that people disagree about are missing. Reviewers are not
counted. Whoever saw a question with several options and ticked none counts as well: when one of
three people ticks an option, its share is 1/3. In labels that you imported, only an empty answer that
is in the file counts as none.

**Pairs for training.** Each row of **TRL preference** says how many people preferred the chosen
answer (`votes_chosen`), the other one (`votes_rejected`) or neither (`votes_tie`), and how strongly
on average (`mean_strength`, below 0 when they lean to the rejected one). `decided_by` is `person`,
`reviewer` or `model`. Models are not among the votes. Under **Which labels?** you can leave out pairs
on which too few people agree, and those where the answer to a yes or no question, such as “Are both
too bad to use?”, is yes. Chats with pictures have a column `images`: as files beside the rows in
`jsonl/`, and inside of the Parquet files. The RewardTrainer of TRL reads only text. Its PRMTrainer,
for steps, is in TRL up to version 1.13.

**Scores of rubrics** are the points that a response reached, divided by the
sum of all positive weights, and never below 0. This is how HealthBench counts. A criterion with a
negative weight takes points off when it is met. Criteria that nobody answered are left out. The public
code of HealthBench lets a single response go below 0, and only cuts the mean over all of them off.

**Training with rubrics.** verl has no reward function for them: yours gets the criteria in
`extra_info`, and the README in the export has one to begin with. The responses that people graded are in
each row as well, so you can test a model as the judge before it gives rewards.

**At the edge.** Labels that go beyond the picture are cut there in YOLO and Pascal VOC, and the
export says how many. MOT has a visibility for each box: where nobody labeled it, it is worked out
from the boxes in front and the edge of the picture. The choices of the template for tracking become
1, 0.75 and 0.25.

**GeoJSON** files in degrees open in QGIS on top of the GeoTIFF, those in pixels in QuPath on top of
the slide. When you import one, coordinates can also be in the system that the file names, or in that
of the picture. A file with the name of a picture belongs to it. The shapes of any other file go to
the pictures that show their place, so one layer of QGIS can cover a whole flight. When several
pictures show the same place, such as those of two months, **Import labels** asks which of them get
the shapes. Those that are not finished are chosen at first. The class is the
classification of QuPath, or the property `class`, `label`, `category` or `type`. The other
properties become attributes when there are at most eight.

**NIfTI** exports are a dataset for nnU-Net: `labelsTr/`, `dataset.json`, and `imagesTr/` when you
include the files. `cases.csv` says which file is which item. A scan that came as NIfTI gets its own
header back. One that came as DICOM gets the matrix that ITK would give it.

The other scans of the patient come along as channels: `_0000` is the labeled one, and `_0001` and
the next ones are put on its voxels. `dataset.json` names them. nnU-Net wants the same channels in
every case, so a series that some cases do not have is left out, and the export says so.

**DICOM SEG** files belong to the study of the scan. The number of the patient in them is the code
from above, so set it back before you send them to an archive that sorts by it. Segments in which
slices were filled in or found by a model are `SEMIAUTOMATIC`, and those that a model made alone
`AUTOMATIC`.

#### Measurements for a study

**Measurements (CSV)** has a row for each label of a medical image: the scan, the code of the patient,
the days since the first scan, the class, the reader, the slice, both diameters, area, volume, and the
mean, lowest and highest value inside. `suv_mean`, `suv_lowest` and `suv_highest` are the uptake by
body weight, also for a lesion that was outlined on the CT with a PET beside it.

Choose **What every person and model said** to get a row for each reader. When at least two readers
measured the same three things, `agreement.csv` says how far they agree, and the page of the export
shows it: the intraclass correlation with a range, ICC(2,1) where all readers measured everything and
ICC(1,1) otherwise, and for each two readers the mean difference with the limits of agreement after
Bland and Altman. The range comes from drawing the things again 1,000 times, so it differs a little
from that of programs that use the F distribution.

**nuScenes** exports open with `nuscenes-devkit`. Scans and objects that came from nuScenes keep their
tokens and the files their names, so the tables can take the place of the old ones. Without the files,
the export has only the tables. `splits.json` has the scenes of each split, for the evaluation: pass
its names as `eval_set`, which is `all` without splits. Splits that are called `train`, `val` or
`test` begin with `own_`, because the devkit has scenes of its own under those names.
`num_lidar_pts` counts the points in each box, and the evaluation skips boxes without any.

**KITTI** describes cuboids as the camera sees them, so to import them, the ZIP file needs `calib/`
beside `label_2/`. Projects with pictures get the boxes in the picture instead, also those called
`DontCare`, and need no `calib/`. How much is hidden and cut off goes into the attributes
`occluded`, a number or a choice with the ids `0`, `1` and `2`, and `truncated`, a share of the
object.

A drive becomes one file in `training/label_02`, with a line for each object in every scan, as in
the KITTI tracking benchmark. Such files can be imported as well. To export labels that fit the
pictures and calibration you have, add each scan with the text of its file as metadata:

```python
scans = [
    {
        "id": f"{path.stem}.bin",
        "file": path,
        "metadata": {
            "calib": Path(f"training/calib/{path.stem}.txt").read_text(),
            "image_size": [1242, 375],
        },
    }
    for path in Path("training/velodyne").glob("*.bin")
]
data.add(scans)
```

Every export has a `README.txt` that says how to load it and what was left out. Positions in
OpenAnnotate JSON Lines are pixels of the picture as shown, milliseconds, and characters (Unicode
code points) counted from 0. In a drive, each keyframe has the coordinates of its own scan, and
`item.poses` leads from each scan into the first one.

### Lance tables

Training data in [Lance](https://lance.org) or LanceDB goes to people and back with the Python
package. The server needs nothing for it. Install `openannotate-sdk[lance]` where your table can be
opened. This one has the columns `id`, `video`, `prompt` and `embedding`:

```python
clips = client.datasets.create("Clips")
clips.add("s3://my-bucket/clips.lance")
follows = oa.Question("Follows prompt", ["Yes", "Partly", "No"])
review = client.projects.create("Clip review", dataset=clips, schema=[follows])
```

- **Ids:** labels find their row by the column `id`, a text or whole number. If yours has another
  name, say so: `add(table, columns={"id": "clip_id"})` and `write_labels(table, on="clip_id")`.
- **Files:** pictures, recordings and clips in blob or binary columns are uploaded, a few at a time.
  Name the column if it is not called `image`, `audio` or `video`: `columns={"video": "clip"}`.
  Addresses of files stay addresses, which the server then has to be able to open.
- **Everything else** becomes metadata, such as the prompt of a clip. Lists of more than 32 numbers
  are left out.

When people have finished some, write the labels into the same table:

```python
table = review.write_labels("s3://my-bucket/clips.lance", tag="clip-review-1")
```

| Column | Holds |
|---|---|
| `label_` and the id of a question | Text for one choice, a list for several, a number, or a bool. For questions about parts of a chat, a list with `target`, `value` and `note` |
| `label_QUESTION_note` | The reason, if the question asks for one |
| `label_marks` | A list with the `class`, `kind` and `attributes` of each mark, and where it is, see below |
| `label_relations` | A list with the `relation`, and `source` and `target` as positions in `label_marks`, from 0 |
| `label_agreement`, `label_finished_at` | How much people agreed, and when the task was done |

Where a mark is: `box` as x, y, width, height with `angle`; `rings`, `line` and `keypoints`;
`mask_size` and `mask_counts` as COCO has them; `row_lines`, `column_lines` and `cells` of tables; `center`, `size` and `rotation` of cuboids; `start`
and `end` in texts; `start_ms`, `end_ms` and `text` in recordings; `keyframes` and `end_frame` of
tracks. Only those that your classes use are there.

Rows without a finished task are null. Running it again replaces the columns of this project and no
others. Use another `prefix` for each project that writes to the same table. The files with your
media are not written again, and others can add rows meanwhile. If it says that there was a conflict
all the same, run it again. The tag keeps this version: `lance.dataset(address,
version="clip-review-1")`. Replaced labels take up room until you clean up old versions with Lance.

### Load them

With [pycocotools](https://pypi.org/project/pycocotools/),
[datasets](https://huggingface.co/docs/datasets) and pandas:

```python
import pandas as pd
from datasets import load_dataset
from pycocotools.coco import COCO

coco = COCO("coco/annotations/instances_train.json")  # COCO JSON with a part called train
pairs = load_dataset("dpo")  # TRL preference
photos = load_dataset("imagefolder", data_dir="animals")  # Hugging Face image folder
tasks = pd.read_json("labels/labels.jsonl", lines=True)  # OpenAnnotate JSON Lines
print(len(coco.anns), len(pairs["train"]), len(photos["train"]), len(tasks))
```
