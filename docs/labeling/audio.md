# Label audio

![A story read by three people: the wave in the color of who speaks, a row for each speaker below it, and what each of them says.](../images/label-audio.webp)

1. Press <kbd>G</kbd> to go to the next sound without a label.
2. Press <kbd>H</kbd> to label it. It plays, and you can type what is said.
3. Press <kbd>Enter</kbd> when you are done. The next segment opens and plays.

You can also drag in the wave. The segment plays, and you can type at once. <kbd>Esc</kbd> leaves the
text, and the next digit is for the next segment. Edges snap to sounds. **Transcripts** chooses the
classes that have a text.

- **Who speaks:** <kbd>1</kbd> to <kbd>8</kbd> choose the speakers that are there, and <kbd>N</kbd>
  takes the next one. For others press <kbd>C</kbd>, type the number and press <kbd>Enter</kbd>.
- **A microphone for each person:** every channel has its own wave. Drag on one to mark whoever
  speaks there. <kbd>E</kbd> plays the next channel alone, <kbd>Shift</kbd>+<kbd>E</kbd> all of
  them. Somebody who speaks over others counts as a sound without a label.
- **One recording for all:** when no sound is left, choose **Listen for people who speak over
  others**.
- **Correct a transcript:** let it play and press <kbd>W</kbd> when you hear a wrong word. The word
  is selected. Use <kbd>←</kbd> and <kbd>→</kbd> if it was the one beside it, type the right word,
  and press <kbd>Enter</kbd> to go on.
- **Tags:** type `[` to choose one, such as [laughter]. They are the tags that the instructions or
  the descriptions of the classes name. Others are underlined.
- **In parts of one length:** a digit labels the marked part and the next one follows, as in
  [measurements over time](time-series.md).

## Start from what a model heard

With the [model server](../models.md#speech-as-text), who says what stands there before you type
anything.

1. **Say who speaks.** A model tells voices apart, and does not know whose they are. Where your
   speakers have names, such as Doctor and Patient, a segment says **Voice 1** until you choose
   somebody. Select it and press <kbd>Shift</kbd> with the digit of a speaker: everything of that
   voice is theirs. The digit alone changes only this segment. Speakers that have only a number get
   one right away. When each person has a microphone, every voice is one of them.
2. **Listen and correct.** The word that you hear lights up. Words with dots below are those that the
   model was unsure of, and <kbd>U</kbd> goes to the next one. Click on a word to hear it from there,
   or press <kbd>W</kbd> at the wrong word that you just heard.
3. **Divide.** <kbd>S</kbd> cuts a segment between the two words next to the playhead, and
   <kbd>Alt</kbd>+<kbd>Enter</kbd> at the text cursor.
4. **Move a word.** Select a segment, zoom in, and drag the thin lines between its words in the wave.

Words that you leave as they are keep their times. What you type gets the time of what it stands for,
or the room between its neighbors. Nothing of this stops you from typing.

**Two texts.** If the project asks for the transcript a second time, such as “66” for “sixty six”, it
has a line of its own below the first. [Projects](../projects.md) have that when a class has
**Write each transcript in a second way too**.

Before you label, **Explore** shows all recordings on [maps](../data.md#explore-a-dataset): by who
speaks, by what is said, and by what they sound like.

## Calls of animals and sounds of machines

Calls lie over each other, so they are boxes: from when to when, and from which frequency to which.
Start a project with **Animal calls**, or check **Boxes on the spectrogram** for a class of your own.

1. Drag over a call on the spectrogram. Drag an edge or a corner to size the box.
2. Press the digit of its class. The species and the kind of call are beside it.
3. Type exact times and frequencies there if you know them.

The same with keys: <kbd>A</kbd> and <kbd>D</kbd> begin and end a box at the playhead, with the
frequencies of the last one. <kbd>U</kbd>, <kbd>Y</kbd>, <kbd>Z</kbd>, <kbd>X</kbd>, <kbd>V</kbd> and
<kbd>B</kbd> move its edges. Classes that are no boxes stay stretches below the spectrogram.

**How the spectrogram looks** is beside its button. Choose what you listen to, or your own window,
frequencies and contrast. Your browser remembers it for the project. Drag the lower edge to make it
higher.

| For | Window | Frequencies | Plays at first |
|---|---|---|---|
| Speech | 5 ms | 0 to 5 kHz | As recorded |
| Birds | 10 ms | 0 to 12 kHz | As recorded |
| Bats | 3 ms | 10 to 120 kHz | 10 times slower |
| Whales | 2 s | 10 to 1,000 Hz, in octaves | 10 times faster |
| Machines | 50 ms | From 20 Hz, in octaves | As recorded |

Nobody hears a bat at 50 kHz. Played 10 times slower it is at 5 kHz. Below 0.5× and above 3× the
pitch changes with the speed; in between it stays. Quiet recordings are made louder then. To hear one
call alone, select its box and press <kbd>I</kbd>.

A model can go first: [BirdNET+ and PE-A-Frame](../models.md#find-sounds-by-name) find animals and
other sounds by the names of your classes.

Recordings can be hours long, and have up to 384,000 samples a second. Only the part in sight is
loaded, from the original file.

## Keys

| Keys | What they do |
|---|---|
| <kbd>Tab</kbd>, <kbd>Shift</kbd>+<kbd>Tab</kbd> | Play or pause, back two seconds. Also while typing |
| <kbd>Space</kbd> | Play or pause |
| <kbd>←</kbd>, <kbd>→</kbd> | Back, forward one second |
| <kbd>K</kbd>, <kbd>L</kbd> | Play, repeat the selected segment |
| <kbd>O</kbd>, <kbd>P</kbd> | Slower, faster |
| <kbd>E</kbd>, <kbd>Shift</kbd>+<kbd>E</kbd> | Hear the next channel alone, hear all |
| <kbd>↓</kbd>, <kbd>↑</kbd> | Next, previous segment |
| <kbd>G</kbd> | Next sound without a label |
| <kbd>Enter</kbd> | Type. When done, go on and play the next segment |
| <kbd>W</kbd> | Correct the word you just heard |
| <kbd>U</kbd> | Next word that a model was unsure of |
| <kbd>Shift</kbd>+<kbd>1</kbd> to <kbd>8</kbd> | Give everything of the same voice to a speaker |
| <kbd>H</kbd> | Label the sound at the playhead |
| <kbd>N</kbd> | The next speaker |
| <kbd>A</kbd>, <kbd>D</kbd> | Start a segment at the playhead, end it |
| <kbd>S</kbd> | Split at the playhead, between two words where they have times |
| <kbd>Alt</kbd>+<kbd>Enter</kbd> | Split at the text cursor |
| <kbd>J</kbd> | Join with the next segment of its class |
| <kbd>Shift</kbd>+<kbd>A</kbd>, <kbd>Shift</kbd>+<kbd>D</kbd> | Move the start, the end to the playhead |
| <kbd>Z</kbd>, <kbd>X</kbd> | Start 10 ms earlier, later. With <kbd>Shift</kbd> 100 ms |
| <kbd>V</kbd>, <kbd>B</kbd> | End 10 ms earlier, later. With <kbd>Shift</kbd> 100 ms |
| <kbd>Delete</kbd> or <kbd>Backspace</kbd> | Delete the segment |
| <kbd>M</kbd> | Snap to sounds and other edges, on or off |
| <kbd>F</kbd>, <kbd>Shift</kbd>+<kbd>F</kbd> | Show the whole recording, zoom to the selection |
| <kbd>+</kbd> or <kbd>=</kbd>, <kbd>-</kbd> | Zoom in, out |
| <kbd>Page Down</kbd>, <kbd>Page Up</kbd> | Next, previous page of a long recording |
| <kbd>T</kbd> | Spectrogram |
| <kbd>I</kbd> | Hear only the frequencies of the selected box |
| <kbd>U</kbd>, <kbd>Y</kbd> | With a box selected: its highest frequency up, down. With <kbd>Shift</kbd> the lowest |

While you type, letters are text. Hold <kbd>Alt</kbd> (on a Mac <kbd>Control</kbd>) to use the keys
for playing and marking, for example <kbd>Alt</kbd>+<kbd>S</kbd> to split. For the next and previous
segment, hold <kbd>Alt</kbd> (<kbd>⌥</kbd> on a Mac). <kbd>Esc</kbd> leaves the text.
