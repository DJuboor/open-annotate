# Label measurements over time

For sensors, machines, ECGs, sleep recordings, and everything else with a value for each moment.

![An ECG with two channels. One heartbeat was marked, and 221 more that look like it are proposed with dashed lines.](../images/label-time-series.webp)

1. Press a digit to choose a class.
2. Drag over the part it is about. For a moment, such as a heartbeat, click it.
3. Press <kbd>Shift</kbd>+<kbd>J</kbd>. Every place that looks like it is proposed.
4. Move the slider to **Fewer** or **More** until only right ones are left, click those that are
   wrong, and press <kbd>Enter</kbd>.

All channels lie below each other with the same time, and the strip at the top shows the whole
recording. A label is about all channels. To label only one, press <kbd>O</kbd> and mark on it, or
click the time of a label in the bar below the channels and choose them there.

- **Heartbeats:** in an ECG, **Find the heartbeats** (<kbd>Shift</kbd>+<kbd>G</kbd>) marks them all, and
  you change those of another kind. See [what it is good
  at](../models.md#find-the-heartbeats-of-ecgs).
- **Correct one:** the next digit is for the next label. Click a label first to change its class.
- **Label everything:** <kbd>G</kbd> goes to the next part without a label, and <kbd>H</kbd> labels
  that part up to its neighbors.
- **When a value says it:** press <kbd>U</kbd> to find where a channel is above or below a value, for
  example a pressure below 8 bar for at least 60 seconds.
- **Where edges go:** they snap to edges of other labels, and moments go to the tip that you point
  at, such as that of a beat, also when you click at its foot. Hold <kbd>Alt</kbd> to place them
  exactly, or turn it off with <kbd>M</kbd>.
- **See small changes:** <kbd>T</kbd> fits the height of each channel to what is in view. The menu
  beside the name of a channel makes it higher, moves it, hides it, lays it over the one above, or
  takes a scale that you type.

**In parts of one length.** Sleep is staged in parts of 30 seconds. When classes in the [label
schema](../projects.md#label-schemas) are for whole parts, one part is marked, a digit labels it,
and the next one follows. <kbd>Shift</kbd> and the digit label all parts up to the next change, or
as far as you can see. Drag to mark several. Neighbors of one class become one label. If parts are
left without a label, you are asked before you submit.

**Stages and events together.** Other classes of the same schema mark what happens in between, such
as an arousal. Put the pointer where it begins and press its digit. Move to its end and press the
digit again, or click. You can label stages meanwhile. The template **Sleep study** has both.

**What Find the rest can do.** It compares shapes, on the channels that the label is about, or on all
that show. It finds beats, steps, strokes and cycles that repeat. It does not find what only means
the same but looks different, such as sleep stages. Two kinds that look alike are both proposed, so
look through them: <kbd>↓</kbd> goes to the next one.

**In all recordings** (<kbd>Shift</kbd>+<kbd>K</kbd>) does the same for the other recordings of the
project, and suggests what you choose there. It is for people who manage the project. See [how it
works](../models.md#find-what-looks-like-one-label-in-all-recordings).

**With cameras.** Recordings can have videos beside them, as those of [robots](robots.md) do. They play
above the channels.

Whether a class is for moments is a setting of the class in the [label
schema](../projects.md#label-schemas).

## Channels as your field looks at them

A project can say which channels people see, in which order, and with which filters. Everybody who
labels in it then sees the same, and labels keep the names of the channels in the file.

1. Open a recording of the project. At the top, open the list of channels, such as **2 channels**, and
   choose **Set up for everybody**. You see this if you can manage the project.
2. Begin with a set: a night of sleep by the rules of the AASM, an EEG from front to back or against
   the common average, an ECG with 12 leads, or every channel as it is.
3. Click a channel to change it. The recording follows at once.
4. Choose **Save for everybody**. This makes a new version of the label schema.

For each channel you can set:

- **Measured by** and **Minus:** one channel, or one minus another or minus the mean of several.
- **Names in other recordings:** one in each line, such as `F4-M1` or `F4 minus M1`. The first that a
  recording has is shown. `EEG F4-Ref`, `F4` and `f4.` are the same name, and so are `A1` and `M1`,
  the old and the new one. What a recording does not have is listed below its channels.
- **Filters:** what is slower or faster than a limit goes, and the hum of 50 or 60 Hz. Waves stay
  where they are, because the filters go over the signal forwards and backwards. These are
  Butterworth filters of the second order, the same as `scipy.signal.sosfiltfilt` gives.
- **Scale:** around zero, such as 75 µV between two thin lines, from one value to another, or so that
  the signal fits.
- **Shows:** the signal, how fast it changes, the strength of a band such as delta from 0.5 to 4 Hz,
  a spectrogram, or the heart rate between beats that are labeled.

Press <kbd>I</kbd> to see what was measured, without filters. A notice says so until you press it
again. The files themselves never change.

Two channels can only be taken from each other when they were measured at the same rate.

**Time of day.** When an EDF or WFDB file says at what time it began, the ruler and the list of labels
show it, such as 22:47. Click the time below the channels, or press <kbd>Shift</kbd>+<kbd>T</kbd>, to
go to a time, or to change to times from the start. The date is not kept. For recordings that were
added to a dataset before this was there, choose **Prepare again** in the dataset.

## Measure an ECG

- **Calipers:** press <kbd>K</kbd> and click two places. Between them stands how long it is, how often
  that fits in a minute, and how much higher one is. Clicks go to the tip of a wave; hold
  <kbd>Alt</kbd> to place them exactly. Thin lines repeat the same step to both sides, and
  <kbd>←</kbd> and <kbd>→</kbd> walk along by it. They stay until you press <kbd>K</kbd> again.
- **Paper:** press <kbd>Y</kbd> for 25 mm/s and 10 mm/mV, and again to go back. Squares of 40 ms and
  0.1 mV lie behind every ECG that is large enough for them. Screens differ in size, so a millimeter
  is not exactly one with a ruler.
- The template **Heartbeats** has beats and rhythms, such as atrial fibrillation. **Waves of an ECG**
  has P waves, QRS complexes and T waves. Both use the names of WFDB, so an export has its codes.

## Get a night out

**Stages and events** gives two tables for each recording: one row for each part with its stage (W,
N1, N2, N3, R, or UNS for none), and one row for each event with its onset and duration in seconds.
Both have the time of day. **EDF+ annotations** gives a file that EDFbrowser and MNE open beside the
recording.

## Keys

| Keys | What they do |
|---|---|
| <kbd>←</kbd>, <kbd>→</kbd> | Cursor back, forward. With <kbd>Shift</kbd> by one sample |
| <kbd>Space</kbd>, <kbd>Shift</kbd>+<kbd>Space</kbd> | Next part of the recording, the part before |
| <kbd>↓</kbd>, <kbd>↑</kbd> | Next, previous label, or place that was found |
| <kbd>G</kbd> | Next part without a label |
| <kbd>Ctrl</kbd>+<kbd>A</kbd> | Select all labels. On a Mac <kbd>⌘</kbd>+<kbd>A</kbd> |
| <kbd>+</kbd> or <kbd>=</kbd>, <kbd>-</kbd> | Zoom in, out |
| <kbd>F</kbd>, <kbd>Shift</kbd>+<kbd>F</kbd> | Show the whole recording, zoom to the selection |
| <kbd>T</kbd> | Fit the height to what is in view, or to all of it |
| <kbd>A</kbd>, <kbd>D</kbd> | Start a label at the cursor, end it. For a moment <kbd>A</kbd> is enough |
| <kbd>H</kbd> | Label the part at the cursor that has none |
| <kbd>Shift</kbd>+<kbd>J</kbd> | Find the rest |
| <kbd>Shift</kbd>+<kbd>K</kbd> | Find it in all recordings |
| <kbd>Shift</kbd>+<kbd>G</kbd> | Find the heartbeats |
| <kbd>U</kbd> | Find where a channel is above or below a value |
| <kbd>Enter</kbd>, <kbd>Esc</kbd> | Keep what was found, dismiss it |
| <kbd>S</kbd>, <kbd>J</kbd> | Split at the cursor, join with the next label of its class |
| <kbd>Shift</kbd>+<kbd>A</kbd>, <kbd>Shift</kbd>+<kbd>D</kbd> | Move the start, the end to the cursor |
| <kbd>Z</kbd>, <kbd>X</kbd> | Start one sample earlier, later. With <kbd>Shift</kbd> ten |
| <kbd>V</kbd>, <kbd>B</kbd> | End one sample earlier, later. With <kbd>Shift</kbd> ten |
| <kbd>Delete</kbd> or <kbd>Backspace</kbd> | Delete the label |
| <kbd>O</kbd> | Mark only the channel under the pointer, or all |
| <kbd>M</kbd> | Snap, on or off |
| <kbd>Shift</kbd>+<kbd>T</kbd> | Go to a time |
| <kbd>K</kbd> | Calipers, or put them away |
| <kbd>Y</kbd> | An ECG as large as on paper, or as before |
| <kbd>I</kbd> | Filters off for a look, or on again |

These are different when recordings are labeled in parts of one length:

| Keys | What they do |
|---|---|
| <kbd>←</kbd>, <kbd>→</kbd> | Previous, next part |
| <kbd>Shift</kbd>+<kbd>←</kbd>, <kbd>Shift</kbd>+<kbd>→</kbd> | To where the label changes |
| The digit of a stage | Label what is marked, and go on |
| The digit of an event | Begin it at the pointer, and end it there |
| <kbd>Shift</kbd>+<kbd>1</kbd> to <kbd>9</kbd> | Label up to the next change, and go on |

These are for the channel under the pointer:

| Keys | What they do |
|---|---|
| <kbd>E</kbd>, <kbd>Shift</kbd>+<kbd>E</kbd> | Higher, lower |
| <kbd>Shift</kbd>+<kbd>↑</kbd>, <kbd>Shift</kbd>+<kbd>↓</kbd> | Move it up, down |
| <kbd>Shift</kbd>+<kbd>O</kbd> | Lay it over the one above, or take them apart |
| <kbd>Shift</kbd>+<kbd>H</kbd> | Hide it. The list of channels at the top brings it back |

**With the mouse:** the wheel moves through time, or through the channels when there are more than
fit. Hold <kbd>Ctrl</kbd> (<kbd>⌘</kbd> on a Mac) to zoom at the pointer. A double click on a label
zooms to it.

**With a finger:** drag to move through time and pinch to zoom. To mark a stretch, rest a finger on
its start and then drag. Or tap where it starts, **Start here**, tap where it ends, and **End here**.
Tap a moment to mark it.
