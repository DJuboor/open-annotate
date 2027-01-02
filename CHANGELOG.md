# Changelog

What changes for people who use or run OpenAnnotate. Versions follow [Semantic
Versioning](https://semver.org).

## Unreleased

### Before you update

- After this update, recordings, videos, scans and time series are read once in the background.
  Labeling goes on meanwhile. The container image is about 300 MB larger, because it holds the small
  models for maps, search and videos.
- `OA_DEMO_VISITORS`, which made an installation a public demo, is gone: the demo at
  [openannotate.org/demo](https://openannotate.org/demo) replaces it. An installation that used it is
  an empty one now, so set it up before others can reach it.
- The model server finds things by name with LLMDet, which leaves people less to correct than MM
  Grounding DINO in our comparison. `OA_ML_DETECT=mm-grounding-dino-tiny` keeps the old model.
- The model server downloads about 5.9 GB by default, up from 3.6 GB.
- Ticking nothing in a question with several options is an answer now: two people who both tick
  nothing agree, and votes in a table of answers count them. Each task weighs the same in agreement,
  however many people labeled it, and people who were asked later because others disagreed do not
  count. So numbers of agreement can change with this update.
- The score in **Rubric grades** is the points reached divided by the sum of the positive weights, and
  never below 0, as on the screen and in HealthBench. Criteria have `points` in place of `score`.
- API: in `/projects/{id}/quality`, `alpha` of a class is about what people marked, and no longer
  about whether a task has one at all, which is `presence` now. `kappa` of two people is one number
  over everything, and Cohen's kappa for each question is in `by_class`.
- Importing CTM makes segments up to a pause of half a second, where it made one for each word,
  and words without a speaker get the class `speech` instead of `word`.
- A TextGrid that you export has a tier for each attribute.

### The labeling pages

- **One bar below the work shows what comes next**: what you selected with everything that is asked
  about it, how many suggestions are left to check, or a model that can begin. The right side has
  the classes and the questions, and fits on a laptop without scrolling. What you labeled stands
  behind the number of its class.
- **A review leads from one difference between people to the next**, in every kind of data. It shows
  the place, what is in question, and a button for each version with the faces of those who said it:
  keep or remove, two classes, two outlines, two answers, two texts with the words underlined that
  differ. One click or digit decides, and the next one comes. What most people said is filled in,
  and a pink dot marks what only the reviewer can decide. `GET /tasks/{id}/disputes` gives the same
  to programs. Where one person labeled the item, <kbd>Enter</kbd> goes through their labels one by
  one.
- **Buttons, menus and settings say it in one or two words**, on every page. What needs more stands
  behind a small **i** beside the name, and every button says its key when you point at it.
- Suggestions and reviews use the same words everywhere: **Check**, **Keep**, **Remove**, **Keep
  all**. Some names of 1.1 are shorter: **Many at a time** is **Many at once**, **Change it again**
  is **Change**, and **Give to somebody else** is **Reassign**.
- In chats, everything that is asked about the answers is one card with **Submit** at its foot, and
  each criterion is one row. Suggested answers are kept one after the other with a button that stays
  under the pointer.

### Models that label first

- **`just up --models` starts OpenAnnotate together with its models and connects them**: on an NVIDIA
  card, on the graphics card of a Mac, or on the processor, with Docker or without. `just up` keeps
  them from then on, and `just up --no-models` goes back.
- `just up --models --language` adds a language model that sees pictures, Qwen3.5-4B, on an NVIDIA
  card with 24 GB or more. `just models --for ADDRESS` starts only the models, on another machine,
  and prints the lines that connect them.
- `OA_MODEL_SERVER`, `OA_MODEL_SERVER_KEY` and `OA_LANGUAGE_MODEL` name models that every organization
  has without connecting anything. The Helm chart and Terraform set them, with a key made for the
  installation. With Terraform and `model_server = true`, this update replaces the instance of the
  model server: the new one connects by itself, and you disconnect the one you connected by hand.
- The model server downloads its models when it starts and not at the first request. **Settings**,
  **Models** shows how far that is, and on what it runs. With `compose.gpu.yaml`, the chart or
  Terraform, it stops with a reason when it cannot use the NVIDIA card, where it ran on the processor
  unnoticed before. Its NVIDIA image is published for Arm as well.
- **Type what a model should look for, see what it finds** in 50 pictures of the project, and type
  again. Finished pictures say how much work each wording leaves for people, and one click runs it on
  the rest (**Models**, **Words and limits**). A class can have up to five words for models, and a
  limit of its own for how sure a model has to be.
- **`just up --models --phrases` adds a model that reads sentences about pictures**, such as "the
  person holding an umbrella". Use one as the words of a class, under **Words and limits**, or in the
  editor. Of 265 phrases it got 66 of 100 right, where the detector got 11. It needs an NVIDIA card
  with 8 GB or a Mac with 16 GB, and downloads 2.5 GB.
- Where you type words for a model, a line says whether it reads them as a sentence or only looks for
  the words, and what was found says which model found it.
- **The model server marks names in texts and chats**: people, companies, drugs, or whatever your
  classes are called, without a key, training or a graphics card. It reads the description of each
  class. In English articles and abstracts it left 33 to 39 of 100 parts of the work, in German news
  52, in Chinese and Thai about 70. `OA_ML_NAMES=off` leaves it out.
- **Words and limits** works for texts and chats as well: it shows what each wording marks in 50 of
  them, what was wrong or missed in those that people finished, and how much work is left.
- **Runs of a connected model over videos follow what they find**, for any class by its name, and look
  at 10 frames of every second. Before, such runs failed with the included model server. In the
  editor, **Ask a model** looks through the whole video, or only this frame.
- Long recordings and documents finish: the time limit grows with their length, and they are sent two
  at a time.
- Suggestions are checked with one key each. <kbd>Enter</kbd> keeps one, <kbd>Backspace</kbd>
  removes it, and both go to the next. **Keep all** keeps the rest, also with
  <kbd>Shift</kbd>+<kbd>Enter</kbd>, and <kbd>Shift</kbd>+<kbd>Backspace</kbd> removes it.
- Models suggest less often what is labeled already: an overlap of half is enough, where it took 80%.
- A function of your own can label recordings over time and medical images as well: `oa.serve` with
  `takes="series"` or `"volume"`. It gets them, and point clouds, as arrays of numpy. A function that
  takes point clouds got a path before, to a file that nothing could read.
- The model server answers people before runs. On an M1 Max, a click during a run that draws outlines
  waits about half a second instead of two. Outlines of large pictures are drawn about ten times as
  fast, with the same result.
- `bench/models.py` measures what a model server does in an hour, and how long a click waits
  meanwhile.
- Under **Models**, a project that waits for other work before it learns says so.

### Checking what a model found

- **Check objects** shows everything a model found of one class as small pictures on one page, from
  all pictures of the project, the least sure first. One key each says right, wrong or another class,
  and <kbd>Enter</kbd> says that the rest of the page is right. On a phone, a tap is enough. Whoever
  opens a picture next starts from that, and another run of a model leaves it alone.
- That page says how good the model is at each class: how many of its objects are right and how many
  of those that are there it found, each with a range, or how many more it takes to say. Once a model
  reaches the goal you set, one button finishes the pictures that are left, and another one opens
  them again. At least 5 of 100 still go to people who see no suggestions. In the JSON Lines export,
  `finished_by` names what was finished this way.
- Objects from a model that gives no score come first for people to check, where they came last, and
  **Words and limits** says that a limit does nothing there.
- A new sample, **Wildlife cameras**, has 79 photos from the Serengeti and what a real detector found
  in them. Try **Check objects** and **Words and limits** there.
- **Can this model judge for you?** on the Models page shows, for each question, how often people
  agree with each other, how often the model agrees with them, and what its share of yes becomes
  when its errors are taken out.
- Language models that compare responses are asked in both orders, and count as unsure when the answer
  changes with the order. Each criterion of a rubric is asked by itself, without its weight. Models
  that see get the pictures in chats. Chats that a model cannot take are left to people and counted.
- **The page of a model reports what papers do**, each number with a sentence that explains it: F1 at
  50 and 75%, Dice for scans, IDF1 for videos, DER for speakers, WER and CER for transcripts.

### Images and video

- **What you draw in a video follows its object by itself**, several at once, in the browser and
  without another server. You only correct it, and what comes after a correction is followed again.
  An object that is covered hides and comes back, and a cut or the edge of the picture ends it. One
  step back takes away what you drew together with what was followed. <kbd>Shift</kbd>+<kbd>T</kbd>
  turns it off.
- Outlines and brushed areas in videos get a new form in every followed frame, on computers with a
  graphics card.
- In the timeline of a video, diamonds are the keyframes of people, and a lighter stretch was
  followed. <kbd>A</kbd> follows what is selected forwards, <kbd>Shift</kbd>+<kbd>A</kbd> backwards.
- **One button finds and follows everything in a video**, and everything in a picture, with
  <kbd>Shift</kbd>+<kbd>G</kbd>. It needs no graphics card, no key and no other server, and knows 365
  everyday things, such as people, cars, boats and dogs, by the names of your classes in about 15
  languages. It saves work and does not replace people: of 100 objects in test videos it followed 29
  well, and 35 were left to draw. Under **Models** it labels a whole project.
- In narrow windows, nothing in the bar below a video is cut off any more.

### Speech and sounds

- **Recordings come with who says what, word by word.** The model server writes down 14 languages with
  Cohere Transcribe 2.0, with "uh" and half words, and all others with Whisper. It tells voices apart,
  and hears each channel by itself when people have microphones of their own.
- A voice without a name waits for a person: <kbd>Shift</kbd> and a digit give everything it says to a
  speaker. Naming a voice does not count as checking its words.
- Words light up while they are heard. Click one to hear it, divide a segment between two words, drag
  their edges in the wave, and go through the words a model was unsure of with <kbd>U</kbd>.
- A class can ask for each transcript in a second way, such as "66" for "sixty six". Exports have both
  where the format has a place.
- CTM, TextGrid and Whisper's JSON carry the time of each word, in and out. Subtitles break between
  two words instead of running over 84 letters or 7 seconds.
- **Calls of animals and sounds of machines are boxes in time and frequency**, drawn on the
  spectrogram with the mouse, with keys or with a finger, or typed. The template is called **Animal
  calls**.
- The spectrogram has settings for speech, birds, bats, whales and machines, and for its window,
  frequencies, contrast and height. It shows recordings with up to 384,000 samples a second and of
  many hours, from the original file. They play from 20 times slower to 20 times faster, so that bats
  and whales can be heard, and <kbd>I</kbd> plays only the frequencies of the selected box.
- Raven selection tables come in and go out with their frequencies. Labels of Audacity keep theirs,
  and results of BirdNET their Latin names. Recordings of AudioMoth and other recorders bring the time
  and the place where they were made.
- The model server can find sounds by any words with PE-A-Frame, and 11,709 animals by their names in
  Latin and 31 languages with BirdNET+ V3.0. Both are off until you
  [switch them on](docs/models.md#find-sounds-by-name).
- **Words lie in sentences, and sounds in words.** A class can say what it lies in. The audio editor
  shows such layers below each other, speaker by speaker, and each word with its gloss and its sounds.
  <kbd>Y</kbd> makes the words of a sentence, or the sounds of a word, from the text. Edges that meet
  move together, and what lies in a sentence goes along with it. The template is called **Words and
  sounds**.
- Pitch, formants and loudness can lie over the spectrogram, calculated as in Praat, with their values
  at the playhead and for what is selected, and as a table. <kbd>I</kbd> shows the signs of the IPA
  below the text.
- Moments in recordings, such as a tone or a click, have a time and no length.
- ELAN and Praat files come in and go out with their tiers: which one lies in which, who speaks,
  lists of values, translations and points. Recordings with their `.eaf` files become a project in one
  step, and ELAN is a new format for exports.
- A call that a model heard gets its height when you select it and drag over it on the spectrogram.
- A new sample, **Birds in a forest**, has six recordings from a forest in Pennsylvania, with the boxes
  that ornithologists drew and what BirdNET+ hears in them.
- Another, **Words and sounds**, has five recordings in English and one in Vera’a, a language of
  Vanuatu, cut into sentences, words and the signs of the IPA.

### Chats, agents and language models

- Chats, comparisons, rubrics and agent runs are judged on one page. Everything that is asked stands
  beside the text, with a column for each response, and nothing has to be opened first. An agent's
  steps are in a list, and one key gives all steps without an answer the usual one.
- Talking with models has the same page. The questions about the last answers and about the whole
  conversation are beside it from the start, and it is submitted without being ended first.
- Chats take fewer keys: 4 to rate the safety of an answer where it took 13, and 7 for a rubric where
  it took 17. <kbd>Tab</kbd> works as soon as a task opens, <kbd>Enter</kbd> goes on from an answer in
  words, and optional questions no longer come between the required ones.
- **Every prompt can bring its own rubric**, as in HealthBench and in rubrics for training with
  rewards. Files with a column `rubric` come in unchanged. People see one row for each criterion
  with a mark for every response: a letter ticks the response, <kbd>Enter</kbd> says no to the
  others and goes on. The template is called **Rubric of each prompt**.
- **Write a rubric for each prompt** in the browser: criteria with points and tags, all with the
  keyboard. A connected model can draft them, and the page shows which responses meet each one. One
  button on the overview of the project starts grading by the rubrics that people wrote.
- Models judge the criteria that came with each prompt, one request for each, and the page says before
  a run how often each item is sent. Agents can do it over MCP. **Quality** lists the criteria that
  people read differently, with who said what.
- Prompts with their rubrics go out as rows for HealthBench, Rubrics as Rewards and verl. Graded rows
  of HealthBench come in as labels or as suggestions. Two new samples show both sides: answers by
  rubric, and rubrics to write.
- Questions with yes or no about two to four responses have the same marks, and take fewer keys.
- **Preferred model** orders models by all comparisons together, so none comes first because it met
  only weak ones. Each has a range, and the page says which cannot be told apart yet, which were never
  compared, and how often the longer answer won. It counts everybody who compared, and no models.
- **TRL preference** says for each pair how many people preferred which answer, how strongly, and
  who decided. Pairs that too few people agree on can be left out. Chats with pictures in the prompt
  can be exported for DPO, KTO and SFT, with the pictures as files.
- Words in chats are labeled in the formatted text, with its headings, lists, tables and formulas.
  Before, projects with classes for words showed the Markdown itself, and half of it was space.
- In a dataset and under **Explore**, a chat with responses opens at the question that they answer,
  with everything before it above, and the calls of an agent show without a click.
- **Submit** stays at the foot of the panel, long lists of options have two columns, and code in chats
  wraps instead of being cut off.
- The templates for comparisons, rubrics, tool calls, safety and agents ask less, and want no written
  reasons. Projects that exist keep their questions.

### Documents and tables

- **A model reads pages first.** It finds headings, paragraphs, lists, tables, formulas and pictures,
  puts them in the order of reading, and fills in what they say. Press <kbd>Shift</kbd>+<kbd>G</kbd>
  for the open page, or start a run for the whole project. What a PDF says itself is taken from it.
  Scans, tables and formulas are read by PaddleOCR-VL, which you
  [switch on](services/ml/README.md#reading-pages).
- That model makes table labels with rows, columns, merged cells, headers and texts, also for one
  table that you draw. Of 200 tables from scientific articles, 150 needed no correction in PDFs and
  148 in pictures of the page. The class Table of the template **Document layout** takes them.
  Projects that exist stay as they are.
- See a document as it will come out beside its pages, with <kbd>Shift</kbd>+<kbd>D</kbd>. Click a block
  to go to its box, and again to correct it, in tables cell by cell. A click on a cell of a table label
  goes to that cell in the table editor.
- Documents come out as Markdown, HTML, or JSON with every block. Paragraphs that go on over a page are
  joined, and headers, footers and page numbers stay out unless you want them. COCO has the order of
  the blocks.
- **Tables in documents and pictures.** Draw a box around a table, and its rows, columns, merged
  titles, headers and texts are proposed from the words and lines of the page. Drag a line to move
  it, merge cells, type what is wrong. Below the page is the table as it comes out.
- Tables come out as HTML, CSV, JSON with the place of every cell, and as COCO files in the layout of
  PubTables-1M. HTML tables and PubTables-1M come in. Models can propose tables, and `oa.table` makes
  them in Python. GriTS says how alike two tables are, for people and for models.
- With a model server, the words of scans are found as well, so boxes close in on them and take their
  text, and search finds the document.
- Checking texts one by one begins with those the model was least sure of. Removing or moving a block
  no longer leaves a gap in the reading order.
- <kbd>Tab</kbd>, the list of labels and the next suggestion go through a page in its reading order,
  also where it has two columns.
- The template **Invoices and forms** takes the line items as one table, where it asked for a box for
  each line.
- A new sample, **Pages of papers**, has five documents with every block in the order of reading, the
  formulas, and tables down to their merged cells. It needs no model server.

### Medical scans

- **All scans of a patient stand in one view**: up to four series side by side, or one laid over
  another, at the same place, each with its own window. You can draw in any of them. Scans of one
  patient find each other after the import, and a new project asks which series is labeled.
- PET is shown in SUV, and the details of a lesion say its mean and highest uptake, also when it is
  outlined on the CT. Scans say how many days after the first they were taken.
- A template for the two diameters of a lesion shows the lengths while you draw. Diameters, areas,
  volumes and SUV come out as a table, and the export page says how far readers agree, with the
  intraclass correlation and the differences between two readers.
- **Organs, bones and vessels are outlined before anybody opens the scan.** `just up --organs` starts
  a server around TotalSegmentator, and one click under **Models** labels all CT and MR scans that
  nobody has labeled. Its names are matched with your classes by what they mean, and you correct the
  pairs there.
- With a model for it, <kbd>W</kbd> outlines a lesion on all slices of a scan from a few clicks. There
  are examples for nnInteractive and SAM-Med3D.
- Slices that a model made are hollow in the bar beside the scan. `computed` is `model` for them in
  the JSON Lines export, and DICOM SEG files say whether a person, a computation or a model made them.
- nnU-Net exports contain all series of a patient as channels.

### Recordings over time, and robots

- **Say once for a project which channels people see of a recording**: in which order, one minus
  another, with which filters and at which scale. Sets for a night of sleep, an EEG and an ECG with 12
  leads are there to begin with. How fast a signal changes, the strength of a band, a spectrogram and
  the heart rate between labeled beats stand there like any other channel.
- **The heartbeats of an ECG are found without a model server**: press <kbd>Shift</kbd>+<kbd>G</kbd> in a
  recording, or start the **Heartbeat finder** for the whole project. It found 99.9% of the 109,494
  beats of the MIT-BIH Arrhythmia Database, and 99.8% of its marks are right. Which kind a beat is, you
  say, and those least like the others come first.
- **Find one fault in all recordings.** Mark it once and press <kbd>Shift</kbd>+<kbd>K</kbd>: the server
  looks for the same shape in the other recordings of the project. You see the places, choose how
  alike they must be, and suggest them, which can be taken back.
- Score the stages of a night and mark arousals, apneas and leg movements in the same recording, with
  the template **Sleep study**. A night comes out as one row for each part and one for each event, or
  as an EDF+ file that MNE reads.
- Recordings in EDF and WFDB show the time of the day, and <kbd>Shift</kbd>+<kbd>T</kbd> goes to one.
  For recordings that are in a dataset already, choose **Prepare again**. The table of events has it
  in a new last column.
- Calipers (<kbd>K</kbd>) measure intervals and heights, and <kbd>Y</kbd> shows an ECG as large as on
  paper. Rhythms and the waves of an ECG have the codes of WFDB, as beats had.
- **Robot episodes come in with their cameras.** Datasets of LeRobot (versions 2.1 and 3) come from the
  Hugging Face Hub by name, as a folder, as a ZIP or from a bucket, with named joints, and go back to
  LeRobot with the subtask of every moment. Episodes that somebody called no good example can stay
  out. A new sample shows a robot that picks up a brick.
- Recordings can have videos beside them. They play above the channels on the same clock, and one
  camera can be made large.
- Cut a recording into steps with one key: <kbd>N</kbd> begins the next one where the last one ends,
  and names that were used before are offered under the digits. What is selected can be split at the
  cursor and joined with the next one, in recordings and in videos.
- EDF files lose the name of the patient, the birth date, the hospital and the day when they are
  uploaded. A dataset can keep the days. Files in a bucket are not changed, and exports with files take
  the same out.
- WFDB records in several segments and with several rates are read. Annotations count frames, as the
  format says, in and out. Choose **Prepare again** for records with several rates that you added
  before.
- The documentation shows how to connect YASA for the stages of sleep, and says how often it agreed
  with a person. The 100,000 beats of a day can be saved and submitted.

### Driving

- **Drives in the layout of nuScenes come in and go out.** A folder, a ZIP or a bucket becomes a drive
  for each scene, with its sweeps, cameras, calibration, tracks, attributes and visibility. T4 of TIER
  IV can be read too. Exports open with `nuscenes-devkit`, also for its evaluation, and drives come out
  as ASAM OpenLABEL as well.
- **A whole drive at once** (<kbd>Shift</kbd>+<kbd>V</kbd>): all scans added up, so that curbs, poles and
  lanes become visible. A parked car gets one box that holds for every scan that sees it. Choose
  **Prepare again** for drives that you added before.
- Boxes lie on the objects in pictures at speed. A `drive.json` can say when each picture was taken,
  where the scanner was then, and how the lens bends lines, also for fisheye cameras.
- In the template for driving, activity and visibility can change along a track. Functions behind
  `oa.serve` get the time of each scan and the lens of each camera.
- The preview of a 3D file with several scans shows the first of them. Before, a dataset said that
  the file is not a point cloud.

### Maps and search

- **Every kind of data has a map**, where only pictures, texts, chats and documents had one.
  Recordings have three: by who speaks, by what is said and by what they sound like. Videos can be
  compared in the same ways and by what one sees, time series by how their curves run, and 3D scans
  and point clouds by their shape. Small models that come with the app do it on any processor.
- A switch leads from one map of a dataset to the next, with a click or <kbd>W</kbd>. The points fly
  to their new places in the same colors, and what you chose, searched and filtered stays.
- <kbd>H</kbd> plays the recording whose point you point at. Recordings show how the speech in them
  begins, on cards, in lists and beside the map.
- On the map of voices, everybody who speaks in five or more recordings is a region of their own. A
  project can take the same number of recordings of each voice.
- A search in words finds sounds as well, such as "a dog barking", and recordings and videos by what
  is said in them. Similar recordings can be asked for by voice, by words or by sound, also with the
  Python SDK: `dataset.search(like=item, by="voice")`.
- A project says when somebody speaks in the part to learn from and in the one to test on as well.
- Four new samples show what maps are good for: 320 sentences by 40 readers, 400 everyday sounds,
  240 ECGs, and 960 questions to a bank. Each item says where it comes from and under which license.
- On a phone, the likely answers for an area of a map are in sight when the form for them opens.
  Before, a button lay over them.

### Agreement

- **Agreement says how much of it is more than luck**, for questions and for everything people mark,
  and between which values that number surely lies. It stands below the percentage. When there are too
  few tasks to say, the page tells how many more would settle it.
- **Agreement fits the kind of data.** Speech is compared by the time and the words of each speaker,
  however people cut it into turns. A night of sleep is compared part by part, moments such as
  heartbeats within 150 ms, and objects in videos and scans by the area they share over all frames or
  slices. Tasks that were finished before keep their agreement until it is calculated again.
- **Download** on the Agreement page gives all numbers with their ranges, as a paper needs them, what
  each person answered, without names, and a text that says how each number was computed.
- **One answer from everybody.** Where several people answer the same questions, **Agreement** says
  what all of them together say, with more weight for those who are more often right about an answer.
  You see how many final answers that would change and how many waiting tasks it would settle, with
  examples. One button uses what is sure enough, **Undo** takes it back, and what a reviewer decided
  stays. **People** says for each person how often they answer what everybody together says.
- Agreement says on how many tasks somebody started from suggestions of a model, and how much people
  agree on the others.

### Running it

- The whole app can be tried at [openannotate.org/demo](https://openannotate.org/demo), without an
  account. It runs in the browser and answers from a recording, so no server is behind it. It has a
  conversation with two models that you can hold to its end.
- While files are processed, pages load and answers are saved several times as fast:
  `openannotate-server up` runs background jobs in a process of their own. One that takes up all
  memory does not end the app any more.
- A page of answers of **Many at once** is stored in a few statements however many items are on it:
  100 answers in about a tenth of a second instead of a second. Two people who send the same tasks at
  the same moment cannot wait for each other in a circle any more.
- Files of your own come before the files of samples. Whoever added the samples first waited for all of
  them, for the tasks of a new project and for what it learns from the first answers.
- What somebody waits for goes ahead of maps that nobody asked for. Finding everything in a video took
  twice as long beside them on a machine with four processors, and takes no longer now.
- New projects take over the instructions of the template that they begin with.

### Fixed

- The detector of the model server got the description of a class in place of its name, and
  found less.
- A picture beside text in a message was lost when chats in the format of OpenAI came in from
  training files.
- In a Space of Hugging Face, the copy of the database in the bucket could miss what people did
  in the last seconds before a restart.
- A recording that is labeled in half minutes showed two of them at once as soon as the
  instructions beside it were closed.
- A request that held the same label twice was an error of the server. It is refused with a
  reason now.
- On computers without a graphics card, such as remote desktops, a map could block its page for
  many seconds after each movement. It comes to rest in half as many pictures now, and draws each in
  a sixth of the time.
- Some PDFs write a whole row of a table as one text with wide gaps in it, and that was read as
  one word.
- In Lance tables, the times of stretches in recordings lost their parts of a millisecond, which
  matters for heartbeats and for calls of bats. They keep them now.
- A recording that was opened while it was still being read had no waveform until the page was
  loaded again.
- In the list below a recording, some names had no space between their words.
- The spectrogram was hard to see in the dark theme.
- A quiet recording of a device that adds an offset was drawn as a dark bar.

## 1.1.0 (2026-12-31)

- An installation can be a public demo: with `OA_DEMO_VISITORS`, everybody who comes gets a copy of
  an invented team's work for three hours, without an account. They can label, review and change it,
  and cannot add data, reach other computers or have models compute for long.
- When a session ends while a tab is open, the page to sign in appears with the next click, and
  stays. Before, it blinked, and nobody could sign in there.
- A dataset can be read for the search and for its map at the same time. Before, one of the two could
  fail and start again.
- Imports, exports and mails start while models look at several large datasets. Before, they waited
  until one of those was finished.
- A project learns from answers within seconds, also when many datasets were just added. The maps
  that datasets get by themselves are made after everything that somebody waits for.
- The Python SDK needs Python 3.11 or newer. Version 3.10 gets no security fixes any more.
- Every editor waits for a file that is still being prepared, and then opens it. Recordings, videos,
  documents and 3D scans said before that they could not be loaded.

## 1.0.0 (2026-12-30)

The first release.

- **Label** images, video, documents, text, chats and agent runs, audio, time series, point
  clouds, and drives with all their cameras, with the keyboard or on a phone. Boxes and names can be
  marked without a mouse. With hundreds of classes, those an item probably has come first, and one
  you used keeps its key. Work is kept in the browser until the server has it, and can be submitted
  without a connection. The app is in English, and browsers can translate it while people work.
- **Label very large pictures** like a map: mosaics from drones and satellites, slides of a
  microscope and scans of many gigapixels, always sharp. A small picture of the whole shows what
  nobody has looked at yet. Labels are measured in meters or micrometers, and go out and come back as
  GeoJSON, the format of QGIS and QuPath. A layer that covers many pictures is shared out among them.
  Cut one into pieces, and several people share it.
- **Label measurements over time** from sensors, machines and ECGs, with all channels below each
  other. Mark one heartbeat or one step, and everything that looks like it is proposed. Reads CSV,
  Parquet, EDF and the records of PhysioNet, and writes labels in the times of your own files.
  Recordings that are judged in parts of one length, such as a night of sleep, take one key for each.
- **Compare and grade** answers of language models: which is better, a ranking, a rubric, or step by
  step up to the first mistake. Responses can be videos that play side by side.
- **Talk with models while you label:** people write, one or more models answer, and people say
  which answer is better, or write a better one with which the conversation goes on. It needs only a
  list of topics and models with the OpenAI chat API, or a Python function. Shows which model people
  prefer, on what, and how sure that is, and exports to DPO, KTO and SFT.
- **Say what to label** with a label schema. There are 35 templates, and a published version never
  changes. When a class goes away or two become one, their labels move along. Instructions can show
  pictures of hard cases, taken from the editor.
- **Get labels you can trust:** several people per item, more people when they disagree, review,
  known answers mixed into the work, and agreement for every kind of label.
- **See where people disagree** on a map of similar items, made of the photos and texts themselves,
  and settle whole groups of mistakes at once. A wrong answer is corrected on all its items together,
  with Undo.
- **See what was labeled:** how much of each class, what is rare and what was never used, with the
  items behind every bar. Recordings play where they are listed.
- **Let the project learn:** after 50 answers it knows how often it would be right about the next
  ones. With one click it proposes them and asks people first what it is unsure about. A model of
  your own can learn from the same answers.
- **Train a model on your labels:** one click makes a detector from the boxes and outlines of a
  project, on your own model server. It says what it finds and misses, labels the rest, answers your
  programs over an address, and can be taken along as ONNX.
- **Let models help:** suggestions from your own model, from the optional model server, or from a
  model in the browser that outlines what you click. Mark one thing in a picture or a video
  frame, and it finds the others like it. First pass lets a model finish the answers it is sure of,
  after measuring it against people.
- **Correct what a model or tracker made:** transcripts while they play, tracks with a box in every
  frame, boxes that follow an object through a drive.
- **Fill a dataset** from folders, archives, tables of Excel and others, buckets, the Hugging Face
  Hub, web addresses and agent traces, by dropping them anywhere in the window. Photos of an iPhone
  and Word files open as they are. Tables come in as people have them: without names of columns, in
  several files or sheets, with a row for each message of a chat, or with more about files that are
  here. Search it by meaning or by the words in its texts and PDFs, and find duplicates. The tags or
  folders of its items can be the first answers of a project, which can take as many of each kind.
- **Bring medical images** as folders of DICOM or NIfTI files: CT, MR, PET, X-ray, mammography and
  ultrasound. Every scan becomes one item, and names, numbers and dates of the patient are taken out
  before anything is stored. Masks go in and out as NIfTI and DICOM SEG, voxel by voxel.
- **Label organs and lesions** in three planes, with the gray values you need. Outline a few slices
  and the ones between are filled in, or outline one and it is followed until it ends. Sizes are in
  millimeters and milliliters.
- **Move in** from Label Studio, CVAT, Labelbox, SageMaker Ground Truth, Argilla, Roboflow, doccano,
  Prodigy, LabelMe, VIA, brat, ELAN, COCO, YOLO and VOC by dropping their files, with what each person
  said. Say once who a name in them is, and the work is theirs. Labels also come from masks as
  pictures, a folder for each class, tables of answers or boxes, and transcripts of Whisper and speech
  services. What your own model found becomes suggestions.
- **Get labels out** in 40 formats, 37 of which can be read again as well, or as columns of your
  Lance table. Answers can be an Excel table. An export can hold some classes, what was finished on
  certain days, or only what changed since the last one. Public benchmarks come out as they went in,
  and a project from Label Studio goes back with everybody's labels.
- **Get a score that means something:** exports and trainings can keep all frames of a video, or all
  files of a folder, in the same split. The page warns when images for checking look almost the same
  as some to learn from.
- **Run an organization** with roles, teams, invitations, OpenID Connect, SAML, a second factor, an
  audit log, and reports for people, teams and projects that print on paper. See which projects will
  be late, hand the open work of somebody to a colleague, and forget a person when they ask for it.
  Customers follow a project as guests, without the names of those who label.
- **Automate it** with a REST API, webhooks, a command line, an MCP server for agents, and a Python
  SDK. One script makes a project, suggests labels, waits for people and returns rows, and can run
  again without doubles.
- **Start it** with `pip install openannotate-server` and one command. It brings its own database and
  opens your browser.
- **Install it** with Docker Compose, Helm, Terraform on AWS or in a Space of Hugging Face, also
  without internet, with a calculation of what each size costs and how many people it carries.
