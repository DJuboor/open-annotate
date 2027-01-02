# Label

After this page you can label mostly with the keyboard, and you know what happens to your work.

It works in Chrome, Edge, Safari and Firefox, on computers, tablets and phones.

1. Choose **Label** next to a project on **Home**, or at the top right of the project.
2. Press a digit to choose a class, and mark the thing in the data. Where there are only questions,
   the digit answers them.
3. Press <kbd>Ctrl</kbd>+<kbd>Enter</kbd>. The next task opens.

Press <kbd>?</kbd> at any time. It lists the keys that work at that moment.

On a Mac, press <kbd>⌘</kbd> where this page says <kbd>Ctrl</kbd>, and <kbd>⌥</kbd> where it says
<kbd>Alt</kbd>.

OpenAnnotate is in English. If you read another language more easily, let your browser translate it:
in Chrome, right-click the page and choose **Translate to** with the name of your language. The text
or conversation that you label stays as it was written, and all keys stay the same.

**Tools and keys for your kind of data:**

| | |
|---|---|
| [Images](labeling/images.md) | Boxes, outlines, masks, lines, keypoints, and things that are not in the picture |
| [Video](labeling/video.md) | Objects that move, moments, and correcting what a tracker made |
| [Documents](labeling/documents.md) | Fields, line items, tables, the reading order, and pages as text |
| [Text](labeling/text.md) | Names, passages, and which mentions are the same thing |
| [Chats and agent runs](labeling/chats.md) | Which answer is better, conversations with models, grades, solutions step by step, runs with tools |
| [Audio](labeling/audio.md) | Who speaks when, and what is said |
| [Measurements over time](labeling/time-series.md) | Heartbeats, activities, faults of machines, and everything that looks like one of them |
| [Robots](labeling/robots.md) | Subtasks of an episode, with the cameras above the joints, from and to LeRobot |
| [Point clouds and drives](labeling/point-clouds.md) | Boxes in 3D, in one scan or through a drive |
| [Medical images](labeling/medical-images.md) | Organs and lesions through the slices of CT and MR, X-rays, ultrasound |

What is the same everywhere is on this page: [where things are](#where-things-are),
[keys](#keys-in-every-editor),
[questions](#questions), [links between labels](#links-between-labels),
[suggestions](#suggestions), [reviewing](#reviewing), [phones](#on-a-phone-or-tablet) and
[answering many at once](#many-at-once).

## Where things are

- **What you label** is in the middle, with the tools at its left. The button with the sparkle has
  everything that a model can do here.
- **The bar below it** shows what comes next: what you selected, with its class and all that is
  asked about it, how many suggestions are left to check, or a model that can begin.
- **Classes and questions** are at the right. What you labeled stands below its class, and a click on
  the number of a class lists all of it.
- **Zoom and view**, such as light and contrast, are at the lower right. Where something plays, its
  buttons are at the lower left.

Names are short. Point at a button to read what it does and which key does the same. A small **i**
beside a name explains it: point at it, or tap it.

Chats and agent runs have no bar: you read at the left and answer at the right.

## Keys in every editor

| Keys | What they do |
|---|---|
| <kbd>1</kbd> to <kbd>9</kbd>, <kbd>0</kbd> | Choose the class with that digit for what you draw next. Its name stands at the pointer. A label that you select gets the class too. The one just drawn does not: press <kbd>V</kbd> first to change it, and go on drawing |
| <kbd>Shift</kbd>+<kbd>1</kbd> to <kbd>9</kbd> | Open a group of classes, when more than ten classes are in groups. A digit then chooses in that group. Without groups, the classes that you use have the digits, in every task of the project. A digit goes to another class only when you use that one far more often |
| <kbd>C</kbd> | Find a class by its name |
| <kbd>Q</kbd> | Answer the questions about the item with the keyboard, if there are classes too |
| <kbd>↓</kbd>, <kbd>↑</kbd> | Next, previous question, after <kbd>Q</kbd> |
| <kbd>/</kbd> | Find an answer in a long list, or type its name |
| <kbd>R</kbd> | Link the selected label to another one, or pair after pair |
| <kbd>Shift</kbd>+<kbd>R</kbd> | These labels are the same thing, if the project asks for it |
| <kbd>Shift</kbd>+<kbd>G</kbd> | Find everything in a picture or video. Elsewhere, ask a connected model that fits the data |
| <kbd>Shift</kbd>+<kbd>M</kbd> | In a review: take what most people said |
| <kbd>Ctrl</kbd>+<kbd>Z</kbd> | Undo |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd> or <kbd>Ctrl</kbd>+<kbd>Y</kbd> | Redo |
| <kbd>Ctrl</kbd>+<kbd>S</kbd> | Save now |
| <kbd>Ctrl</kbd>+<kbd>Enter</kbd> | Submit. In a review, accept |
| <kbd>Shift</kbd>+<kbd>S</kbd> | Skip the task and say why. In a review, send it back |
| <kbd>Shift</kbd>+<kbd>I</kbd>, <kbd>Shift</kbd>+<kbd>C</kbd> | Read the instructions, read and write comments |
| <kbd>?</kbd> | Show the keys |

With more than a hundred classes or answers, eight that the item perhaps has are at the top, with the
keys <kbd>1</kbd> to <kbd>8</kbd>: what you used in this task, what fits the picture or text, and what
is common in the project. The dataset has to be [searchable by meaning](data.md) for that.

Outside of the editor, <kbd>Ctrl</kbd>+<kbd>K</kbd> searches everything and goes there.

**Saving.** Your work is saved by itself, about a second after a change. The top of the page says
**Saved**. Without a connection you can go on: the changes stay in this browser and are sent later.

**Submitting.** A number on **Submit** counts what still has to be filled in. Press it anyway to go
to the first open question. After submitting, the next task opens, and **Undo** at the top brings the
one before back until you change something. You can submit without a connection, too: it is sent
when the connection is back, or the next time you open OpenAnnotate in this browser.

**Skipping.** **Skip** asks why the task cannot be labeled. A click on a reason skips it. The button
is only there if the project allows skipping.

**Comments.** Open **Comments**, write, and press <kbd>Ctrl</kbd>+<kbd>Enter</kbd>. Select a label
first to comment on that label. The answer appears on **Home**.

**About it.** What is known about the item, such as the prompt a video was made from, stands beside
it if the project shows it.

**Returned work.** If a reviewer sends a task back, it is at the top of **Home**, and the reason is
above the data. Correct it and submit it again.

Two people cannot work in the same task at the same time. To share a very large picture, somebody who
manages the project [cuts it into pieces](data.md#very-large-pictures).

## Questions

- If a project has classes and questions, the digits belong to the classes. Press <kbd>Q</kbd> to
  answer with digits, and <kbd>Esc</kbd> to give them back. If there are only questions, the digits
  answer right away. You see the digits where they work now.
- **Words:** <kbd>Enter</kbd> puts the caret into the field of the current question.
  <kbd>Alt</kbd>+<kbd>↓</kbd> goes on to the next question from there, and
  <kbd>Alt</kbd>+<kbd>↑</kbd> to the one before.
- **Yes or no:** <kbd>1</kbd> is yes and <kbd>2</kbd> is no.
- **A rating:** press the number itself. <kbd>0</kbd> is 10 on a scale from 1 to 10. <kbd>-</kbd> is
  the lowest grade of a scale that goes below zero, and 10 on a scale from 0 to 10.
- **Many answers to choose from:** type a few letters of a name or of its meaning and press
  <kbd>Enter</kbd>. Where several can be right, <kbd>Backspace</kbd> takes the last one away. The
  book beside the field shows what each answer means.
- Some answers stand alone, such as "None of these". Choosing one takes the others away.

## Links between labels

These work if the project has relations, in texts, documents, images and every other kind of data.

**One link.** Select a label, press <kbd>R</kbd>, then click the label it belongs to. If several
relations fit, a list opens at the pointer: type a few letters, or press <kbd>Enter</kbd> for the
one you used last. <kbd>Tab</kbd> turns the direction round.

**Many links.** Press <kbd>R</kbd> with nothing selected and click pair after pair. Hold
<kbd>Shift</kbd> for the second click to link the same label to another one as well, for example a
product to its quantity and its price. <kbd>Esc</kbd> ends it.

**The same thing.** Select all mentions of a person or a company and press
<kbd>Shift</kbd>+<kbd>R</kbd>. Or press it first and click them one after the other; in a text,
words without a label get the class of the first one. Press it again to begin another thing, and
<kbd>Esc</kbd> to end it. All mentions of a thing carry the same number, and the list of relations
shows the thing once.

A label with an exclamation mark still needs a link. **Submit** takes you to it, and then you only
click its other end.

## Suggestions

Labels that a model, an assistant or a file suggested are dashed, and the bar below the work says
how many are left to check.

| | Keys |
|---|---|
| **Check** goes to the first one, and shows how sure the model was | <kbd>Enter</kbd> |
| **Keep** makes it yours, and the next one comes | <kbd>Enter</kbd> |
| **Remove** deletes it, and the next one comes | <kbd>Backspace</kbd> |
| **Keep all** and **Remove all** decide about everything that is left | <kbd>Shift</kbd>+<kbd>Enter</kbd>, <kbd>Shift</kbd>+<kbd>Backspace</kbd> |

- **Change one** and it becomes yours.
- **Suggested answers** have a sign next to their question. Press <kbd>Enter</kbd> when one is right,
  or choose it again. If a reason came with an answer, it stands below. It does not become yours when
  you submit, unless the question asks for a reason.
- **Texts in a document:** <kbd>A</kbd> goes through them, one by one.
- **Links** that a model suggested have a sign in the list below the classes. Click it when the link
  is right.

You can submit at any time, and what you leave alone is submitted as it is.

## Reviewing

Choose **Review** on **Home**. Where several people labeled the item, the bar below the work leads
you through what they said differently. For each difference it shows the place, what is in question,
and a button for each version with the faces of those who said it. That can be **Keep** or
**Remove** for something that not everybody marked, two classes, two outlines, two stretches of
time, two answers, or two orders of a page. In texts and formulas, the words that differ are
underlined. Point at a version to see it in the work. When you choose one, the next difference
comes: down the page, from left to right in a picture, and as time goes on in a recording.

![A photo of a street in Taipei in a review. The view is close to a person whom only one of two people marked, and the bar below asks about it with the buttons Keep and Remove and the face of who said each. The card at the right lists the seven differences, each with a pink dot.](images/label-review.webp)

What most people said is filled in, and its button is dark. A difference without a majority has a
pink dot, and waits for you. When you change a review that was accepted before, its decisions are
filled in. **Keep all** confirms everything that is left.

| Keys | What they do |
|---|---|
| <kbd>1</kbd> to <kbd>9</kbd> | Choose a version |
| <kbd>Enter</kbd> | Keep the dark one |
| <kbd>E</kbd> | Change it by hand, and then **Done**. <kbd>Esc</kbd> goes back to the versions |
| <kbd>Backspace</kbd> | Remove it |
| <kbd>Tab</kbd>, <kbd>Shift</kbd>+<kbd>Tab</kbd> | Next, previous difference |
| <kbd>Esc</kbd> | Show everything |
| <kbd>Shift</kbd>+<kbd>Enter</kbd> | Keep all |

The card at the top right lists all differences in the work, and a click leads to one. Questions
that people answered differently have the same dot. A face shows everything that this person labeled,
and **Use these** begins the review again with it.

Where one person labeled the item, the bar says how many labels there are to check. <kbd>Enter</kbd>
goes to the first one, zooms in when it is small, and with each press keeps one and goes to the next.
Correct or remove what is wrong on the way. **Keep all** ends this at once.

At the end choose **Accept**, or **Send back** and say what needs to change, and for whom if several
people labeled the item. How reviews are set up is described in [Projects](projects.md#review).

## On a phone or tablet

Everything can be labeled with fingers.

![Three phone screens: the work that is waiting, a recording with a waveform and what each person says, and two answers of an assistant to compare.](images/phones.webp)

The data fills the screen. Classes and tools are at the lower edge, and below them a sheet with the
questions and the list of labels: pull it up, or tap its handle. When a label is selected, its
class, **Hide**, **Delete** and **⋯** take the place of the tools. **⋯** at the top has the
instructions and the comments. If you hold the phone sideways, the tools are beside the picture.

**Check** in the first row of the sheet goes to the first suggestion and becomes **Keep** there, so
one place to tap goes through all of them. In a review, the versions stand above the sheet.

- **Images, video, documents and point clouds:** one finger draws with the chosen tool, or selects
  with **Select**. Two fingers always move and zoom. While you place a point, a circle above your
  finger shows what is under it.
- **Outlines:** to add a hole, select the outline, open **⋯** and choose **Part or hole**.
- **Video:** drag along the strip to move through the video. It shows the keyframes of the selected
  label. With nothing selected and many labels, it shows for each class where something changes.
  Swipe up on it for the full timeline.
- **Documents:** with **Select**, one finger scrolls through the pages. With **Box**, tap a word to
  label it.
- **Point clouds:** tap an object to fit a box. With the box selected, **Above**, **Side** and
  **Front** show it large, with handles for moving, sizing and turning it. **Camera** shows what
  the cameras saw, if there are pictures. Tap an object there to fit its box.
- **Medical images:** with **Select**, one finger goes through the slices. Two fingers zoom when they
  move apart, and change the gray values when they move together.
- **Text:** tap a word, or rest a finger on it and move over several, then tap a class. Drag the
  round handles to change where a label starts and ends. To mark something inside a label, rest a
  finger on the word.
- **Chats and agent runs:** with several responses you see one at a time. Tap **A** or **B** to
  change. Each keeps the place where you were reading. When one short question is asked about every
  step, its answers stay at the bottom, and the next step is marked after each tap.
- **Audio:** play, and tap **Mark** where somebody begins and **End** where they stop. Or rest a
  finger on the wave and move it. Drag with one finger to go through the recording, and pinch to
  zoom.
- **Measurements over time:** drag with one finger to go through the recording, and rest it first to
  mark. Then tap **Find the rest**.

## Many at once

**Many at once** on **Home** and on the overview of a project fills the window with images or
texts. The slider at the top makes them larger or smaller. It is there if the project has only
questions with fixed answers.

With the mouse or a finger, choose an answer at the lower edge, then click the images it fits, or
drag over them. Dragging again from an image that has the answer takes it away. **Undo** takes back
everything from one drag. <kbd>Esc</kbd> puts the answer down. With a finger, press and hold an
image to open it large.

| Keys | What they do |
|---|---|
| <kbd>1</kbd> to <kbd>9</kbd>, <kbd>0</kbd> | Answer the selected items and go on. <kbd>0</kbd> is the tenth answer |
| <kbd>→</kbd>, <kbd>←</kbd> | Next, previous item |
| <kbd>↓</kbd>, <kbd>↑</kbd> | Item below, above |
| <kbd>Shift</kbd>+<kbd>→</kbd> | Select several. The other arrow keys work too |
| <kbd>Ctrl</kbd>+<kbd>A</kbd> | Select all |
| <kbd>Space</kbd> | Open the item large |
| <kbd>X</kbd>, <kbd>Backspace</kbd> or <kbd>Delete</kbd> | Take the answer away |
| <kbd>A</kbd> | Accept all suggestions |
| <kbd>]</kbd>, <kbd>[</kbd> | Next, previous question |
| <kbd>Ctrl</kbd>+<kbd>Z</kbd> | Undo |
| <kbd>Enter</kbd> | Submit what is answered |

When the list of answers is long, letters find an answer by its name. Then
<kbd>Shift</kbd>+<kbd>A</kbd> accepts the suggestions, and <kbd>X</kbd> does not take the answer
away.

When all items have an answer to a question, the next required question comes by itself.

Suggestions are not submitted here until you accept or change them. You cannot comment or skip here.
