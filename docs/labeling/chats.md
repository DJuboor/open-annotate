# Label chats and agent runs

The text is on the left, and everything that is asked about it on the right. Nothing has to be
opened first: click any answer, in any order. On a phone the questions are below the text. Pull them
up to see more of them.

The digits answer the marked question, and the next one that needs an answer is marked. If an answer
has room for a reason, the caret goes there. <kbd>Enter</kbd> goes on from everything you write, and
<kbd>Shift</kbd>+<kbd>Enter</kbd> makes a new line. Where you write a better answer to train a model
on, <kbd>Enter</kbd> makes the line, and <kbd>Tab</kbd> goes on.

- **Several answers can be right:** choose them, then press <kbd>Enter</kbd>. After an answer such as
  "No harm", which goes together with nothing, the next question comes by itself.
- **Optional questions** are passed over. When nothing else is left, <kbd>Enter</kbd> goes to them,
  and <kbd>Tab</kbd> does so at any time.
- **What helps to decide** stands at the marked question: its explanation, and who suggested the
  answer. Where the answers have explanations too, **What they mean** shows them.
- **A suggested answer** is lighter until you confirm it with <kbd>Enter</kbd> or choose another
  one. At the foot, **All are right** confirms all that are left.
- **Submit** is always at the foot of the questions, and says how many answers are missing.

## Which answer is better

![Two answers of an assistant side by side. Each was judged on its own first, then one line of seven steps says how much better one is.](../images/label-answers.webp)

The responses are in random order, and the order is the same for everybody. What is asked about each
of them has a column for A, for B and so on. Click a letter to read that response. When documents
stand beside them and the window has no room for columns, the responses are below each other.

- **Compare two:** the line goes from "A is much better" to "B is much better", and the digits count
  its steps from left to right. With seven steps, <kbd>4</kbd> means that they are equal. Point at a
  step to read what it means. A project can have fewer steps, or leave out "equal".
- **Ranking:** press the number of the best response, then of the second best. <kbd>1</kbd> is
  response A. The ranking is saved when every response has a place.
- **Videos** stand side by side and play as one. The keys are [below](#responses-that-are-videos).

## What an answer has to do

![A question about the tax on a laptop and two of three answers side by side. Beside them, five criteria that came with the question, each with a tick or a cross for the answers A, B and C.](../images/label-criteria.webp)

Some prompts bring their own list of what a good answer does. Each criterion is a row with a box for
every response. In the marked row an empty box shows the letter that presses it.

1. Press the responses that meet the criterion, or their letters on the keyboard. They get a tick.
   Press once more if one does not: then it shows a cross.
2. Press <kbd>Enter</kbd>. The others get a cross, and the next criterion is marked.

When all of them meet a criterion, <kbd>1</kbd> says so and goes on. When none does, press
<kbd>2</kbd>.

- **Only what is true:** you can go through the list and press nothing but ticks. **No to the 12 that
  are left** below it (<kbd>Shift</kbd>+<kbd>Enter</kbd>) then gives all others a cross.
- **Mistake**, or points below zero, stands at what a good answer does not do. A tick is red there.
- **Suggestions of a model** are lighter. <kbd>Enter</kbd> says that those in the row are right, and
  a press on one that is wrong changes it.
- **On a phone**, and where there is one response, each criterion has **Yes** and **No**. On a phone
  you go through the list for A first, and then for B.

Other questions with yes or no about two to four responses work the same way.

## Write what an answer has to do

![A question about a rosemary that turns brown, and an answer. Beside them, criteria with their points, a tag and the letters of the answers that meet each of them. Two are taken, and the others are suggested.](../images/label-rubric.webp)

Here you write the criteria yourself, for the question at hand. Others grade by them later and cannot
ask you, so each one says a single thing that can be seen in an answer.

1. Press <kbd>C</kbd>, or **Add a criterion**, and write what a good answer does.
2. Say what it counts: <kbd>7</kbd> is 7 points and <kbd>0</kbd> is 10. <kbd>-</kbd> makes it count
   against the answer, for mistakes.
3. Give it a tag if you like. Those that others used in this project are offered as you type.

**When a model is connected**, **Draft criteria** (<kbd>Shift</kbd>+<kbd>G</kbd>) lets it write the
first ones, from the question, the reference and the answers. Nothing of it counts yet. Press
<kbd>Enter</kbd> on those that are right, <kbd>Backspace</kbd> on the others, and change the words of
any. You submit when none is left unchecked.

Below the marked criterion stand the letters of the answers that meet it, as the same model sees
them. Where all of them do, or none, the criterion does not tell them apart and says so: make it
stricter, or take it out. After you change the words, the model looks again. <kbd>M</kbd> asks it about criteria that
you wrote.

You can also paste a list, with one criterion on each line. Points at the beginning or the end, such as
`+5` or `(-3)`, are read.

## Talk with models

![A message about a hotel booking, and two answers to it side by side. The second one is marked as much better, and the conversation goes on with it.](../images/label-conversation.webp)

Some projects have no finished chats. You hold the conversation yourself, about the topic at the
top.

1. Write a message and press <kbd>Enter</kbd>. <kbd>Shift</kbd>+<kbd>Enter</kbd> makes a new line.
   On a phone, tap the arrow.
2. The answers appear while they are being written. Read them. When they are complete, answer the
   marked question beside them. The conversation goes on with the better answer. To go on with the other one, choose **Go on
   with this one** above it.
3. If no answer is good, choose **Write a better answer** (<kbd>E</kbd>) and change the text. The
   conversation goes on as if the model had said that.
4. Write the next message. The caret is in the field already.
5. When you have what you wanted, or it is clear that you will not get it, answer the questions under
   **Overall** and submit. The button says how many messages are missing until then.

- **Which model is A changes** with every message, so do not look for a pattern.
- **A model stopped or failed:** **Ask again** (<kbd>R</kbd>) asks only that one.
- **You wrote the wrong thing:** **Take back** (<kbd>Shift</kbd>+<kbd>Backspace</kbd>) removes the
  last message with its answers, and puts your words back into the field.
- **Read an earlier answer again:** the letters above it show the other answers to that message, and
  the questions beside it show what you said about them.
- **You can leave** while answers are being written. They are there when you come back.

| Keys | What they do |
|---|---|
| <kbd>Enter</kbd> | Go to the message field, and send what is in it |
| <kbd>E</kbd> | Write a better answer. <kbd>Ctrl</kbd>+<kbd>Enter</kbd> saves it |
| <kbd>A</kbd>, <kbd>B</kbd>, and so on | Show that answer where only one is on the screen |
| <kbd>R</kbd> | Ask a model again that failed |
| <kbd>Shift</kbd>+<kbd>Backspace</kbd> | Take the last message back |

## Step by step

![One step of an agent marked as a wrong conclusion, with what the agent should have done instead.](../images/label-agent.webp)

- **Grades:** press the number of the grade. On a scale below zero, <kbd>-</kbd> is the lowest one.
- **Many steps:** the questions are about the step that you are reading, so scroll on or click a step
  in the list.
- **Most steps are right:** mark the wrong ones, then press <kbd>A</kbd> or the line below the
  question. All steps without an answer get the usual one.
- **Solutions:** if a project stops at the first mistake, the steps after it need no answer. You can
  still read them, and they are asked again when you change the answer.
- **Several agents:** each has a color, with its name in the list of steps and above the message.
- **What you found** is red in the list of steps. <kbd>W</kbd> goes from one to the next.

## Mark words

If the project has classes, select words and choose their class. On a phone, tap a word, or rest a
finger on it and drag. Headings, lists and tables stay as they are, and each label is saved with its
place in the original text. Point at a label to see its name. The list of classes has every label,
and what is asked about the one you selected stands above the questions.

- **With the keys:** <kbd>→</kbd> starts in the text. From then on the keys for
  [text](text.md#keys) work, except <kbd>Ctrl</kbd>+<kbd>F</kbd>, and <kbd>Enter</kbd> fills in the
  details of a label. <kbd>Esc</kbd> goes back to the questions.
- **Formulas** between `$` signs, `$$`, `\\( \\)` or `\\[ \\]` are shown as they are printed, and
  marked as a whole.
- **Links** open with the small arrow behind them.
- **Every character:** <kbd>F</kbd> shows the text as it was written, for example to mark the `**`
  around bold words.

## Keys

| Keys | What they do |
|---|---|
| <kbd>1</kbd> to <kbd>9</kbd>, <kbd>0</kbd> | First answer, second answer, and so on |
| <kbd>Tab</kbd> or <kbd>↓</kbd>, <kbd>Shift</kbd>+<kbd>Tab</kbd> or <kbd>↑</kbd> | Next, previous question |
| <kbd>A</kbd> | The usual answer for all steps that have none |
| <kbd>A</kbd> to <kbd>D</kbd> | In a row of boxes: tick that response, or say no to it |
| <kbd>Shift</kbd>+<kbd>Enter</kbd> | No to all boxes that are empty |
| <kbd>N</kbd> | Next question without an answer |
| <kbd>W</kbd> | Next part where something was found |
| <kbd>Shift</kbd>+<kbd>N</kbd> | Next question people disagree on, in a review |
| <kbd>Enter</kbd> | Write a text answer, say that a suggestion is right, or go on |
| <kbd>J</kbd>, <kbd>K</kbd> | Next, previous part |
| <kbd>Space</kbd>, <kbd>Shift</kbd>+<kbd>Space</kbd> | Scroll down, up |
| <kbd>F</kbd> | Show every character, or formatted text |
| <kbd>D</kbd> | Mark words that differ between responses |
| <kbd>O</kbd> | Show or hide the documents that belong to the chat |
| <kbd>T</kbd> | In a ranking: the next response ties with the last one |
| <kbd>Backspace</kbd> | In a ranking: take the last one back |
| <kbd>+</kbd> or <kbd>=</kbd>, <kbd>-</kbd> | Larger, smaller text |

When you write criteria:

| Keys | What they do |
|---|---|
| <kbd>C</kbd> | A new criterion below this one |
| <kbd>↑</kbd>, <kbd>↓</kbd> | Previous, next criterion |
| <kbd>Enter</kbd> | Say that a suggested one is right, or change the words |
| <kbd>Shift</kbd>+<kbd>Enter</kbd> | All suggested ones are right |
| <kbd>1</kbd> to <kbd>9</kbd>, <kbd>0</kbd> | That many points, 0 for 10 |
| <kbd>-</kbd> | Count against the answer, or for it |
| <kbd>Alt</kbd>+<kbd>↑</kbd>, <kbd>Alt</kbd>+<kbd>↓</kbd> | Move it up, down |
| <kbd>Backspace</kbd> | Take it out |
| <kbd>Shift</kbd>+<kbd>G</kbd> | Draft criteria with the model |
| <kbd>M</kbd> | Ask the model which answers meet them |

### Responses that are videos

| Keys | What they do |
|---|---|
| <kbd>Space</kbd> | Play or pause all of them |
| <kbd>→</kbd>, <kbd>←</kbd> | Next, previous frame. With <kbd>Shift</kbd> a second |
| <kbd>↓</kbd>, <kbd>↑</kbd> | Next, previous question |
| <kbd>Home</kbd> | Back to the start |
| <kbd>S</kbd> | Half speed |
| <kbd>L</kbd> | Repeat |
| <kbd>A</kbd>, <kbd>B</kbd> | Show only this one |
| <kbd>M</kbd> | Hear the next one |
