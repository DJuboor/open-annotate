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
choose the channels of a label at the right.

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

**In parts of one length.** Sleep is staged in parts of 30 seconds. When the [label
schema](../projects.md#label-schemas) has a length of a part, one part is marked, a digit labels it,
and the next one follows. <kbd>Shift</kbd> and the digit label all parts up to the next change, or
as far as you can see. Drag to mark several. Neighbors of one class become one label. If parts are
left without a label, you are asked before you submit.

**What Find the rest can do.** It compares shapes, on the channels that the label is about, or on all
that show. It finds beats, steps, strokes and cycles that repeat. It does not find what only means
the same but looks different, such as sleep stages. Two kinds that look alike are both proposed, so
look through them: <kbd>↓</kbd> goes to the next one.

**With cameras.** Recordings can have videos beside them, as those of [robots](robots.md) do. They play
above the channels.

Whether a class is for moments is a setting of the class in the [label
schema](../projects.md#label-schemas).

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
| <kbd>U</kbd> | Find where a channel is above or below a value |
| <kbd>Enter</kbd>, <kbd>Esc</kbd> | Keep what was found, dismiss it |
| <kbd>S</kbd>, <kbd>J</kbd> | Split at the cursor, join with the next label of its class |
| <kbd>Shift</kbd>+<kbd>A</kbd>, <kbd>Shift</kbd>+<kbd>D</kbd> | Move the start, the end to the cursor |
| <kbd>Z</kbd>, <kbd>X</kbd> | Start one sample earlier, later. With <kbd>Shift</kbd> ten |
| <kbd>V</kbd>, <kbd>B</kbd> | End one sample earlier, later. With <kbd>Shift</kbd> ten |
| <kbd>Delete</kbd> or <kbd>Backspace</kbd> | Delete the label |
| <kbd>O</kbd> | Mark only the channel under the pointer, or all |
| <kbd>M</kbd> | Snap, on or off |

These are different when recordings are labeled in parts of one length:

| Keys | What they do |
|---|---|
| <kbd>←</kbd>, <kbd>→</kbd> | Previous, next part |
| <kbd>Shift</kbd>+<kbd>←</kbd>, <kbd>Shift</kbd>+<kbd>→</kbd> | To where the label changes |
| <kbd>1</kbd> to <kbd>9</kbd> | Label what is marked, and go on |
| <kbd>Shift</kbd>+<kbd>1</kbd> to <kbd>9</kbd> | Label up to the next change, and go on |

These are for the channel under the pointer:

| Keys | What they do |
|---|---|
| <kbd>E</kbd>, <kbd>Shift</kbd>+<kbd>E</kbd> | Higher, lower |
| <kbd>Shift</kbd>+<kbd>↑</kbd>, <kbd>Shift</kbd>+<kbd>↓</kbd> | Move it up, down |
| <kbd>Shift</kbd>+<kbd>O</kbd> | Lay it over the one above, or take them apart |
| <kbd>Shift</kbd>+<kbd>H</kbd> | Hide it. **Channels** at the top brings it back |

**With the mouse:** the wheel moves through time, or through the channels when there are more than
fit. Hold <kbd>Ctrl</kbd> (<kbd>⌘</kbd> on a Mac) to zoom at the pointer. A double click on a label
zooms to it.

**With a finger:** drag to move through time and pinch to zoom. To mark a stretch, rest a finger on
its start and then drag. Or tap where it starts, **Start here**, tap where it ends, and **End here**.
Tap a moment to mark it.
