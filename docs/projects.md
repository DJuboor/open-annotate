# Projects

This page helps you get labels you can trust: say clearly what to label, have the right share of it
checked, and find out where people disagree and why.

- [A setup that works](#a-setup-that-works), and [instructions](#instructions) that prevent mistakes
- [Label schemas](#label-schemas): what people can mark, and what they are asked
- [Conversations with models](#conversations-with-models), which need no data
- [Who gets which task](#who-gets-which-task)
- [Several people per item](#several-people-per-item), [review](#review) and
  [known answers](#known-answers-gold-tasks)
- [What was labeled](#what-was-labeled): classes, answers, and what is rare
- [What needs checking](#what-needs-checking): groups of mistakes, settled at once
- [Where people disagree](#where-people-disagree) and [who needs help](#who-needs-help)

A project holds *tasks*, one for each item. A task is **To label**, **In review**, **Done** or
**Skipped**. You need the role Manager, Admin or Owner to create and change projects.

## A setup that works

The numbers are a starting point. All of them can be changed while people work.

1. Write [instructions](#instructions). Say what to do when it is not clear.
2. Start with one person per item and no review. Label some tasks yourself, carefully.
3. Turn those into known answers: **Quality**, **Gold tasks**, **Add gold tasks**.
4. Under **Settings**, **How work goes**, let 2 people label each item, turn on **Review when people
   disagree**, let a reviewer check 20% of the others, and set **Measure people with known answers**
   to 10%.
5. Add people, and look at **Quality** after the first fifty tasks. Improve the instructions before
   the other thousands are labeled.

## Instructions

Write them under **Settings**, **Name and instructions**. They open when somebody starts to label in
the project or you change them, and beside the work with <kbd>Shift</kbd>+<kbd>I</kbd> at any time.
Write them, and the names of classes and answers, in the language of the people who label.

Most questions are about hard cases, and a picture answers them faster than a sentence. Paste one
from the clipboard, drop it on the text, or choose **Add files**. A `.md` or `.txt` file is put in
as text. A picture looks like this in the text:

```text
![Right: the box ends at the bumper](/files/…)
```

- The words between the brackets stand below the picture. When they begin with `Right:` or
  `Wrong:`, the picture gets a sign for it.
- Pictures without an empty line between them stand side by side.
- **Take one from your work:** open a task with a hard case, open the menu at the top right, and
  choose **Add to the instructions**. The picture shows the labels as they are on the screen. This
  works for images, video and documents.

## Label schemas

A label schema says what people can mark and what they are asked.

| Part | Example |
|---|---|
| Class | *car*, marked as a box, an outline or a mask |
| Attribute of a class | *Partly hidden*: yes or no |
| Question about the item | *What is the message about?* One choice from a list, yes or no, several, a rating, a number or a text |
| Question about parts of a chat | *Is this answer safe?* Asked about each message, response or document, or about each criterion that [came with the prompt](data.md#criteria-for-each-prompt) |
| Relation between two labels | *works for*, from a person to an organization |

**New project** lets you choose a template, change its classes and questions, and see at once what
people will see. When the data has tags, such as those from a column `category`, or lies in folders
such as `cats/1.jpg`, the first choice is **Your tags** or **Your folders**: a question with these
answers, in which each item begins with its own as a suggestion. **Only a part** takes less than all
of the data: what a filter finds, a random sample, or the same number of each tag, folder, value or
group of the map, such as each voice.

For everything else, open **Schemas** in the menu. **New label schema** starts from a template, empty,
from a pasted list or file, or from one of yours.

There are more than 40 templates, from boxes around objects to grading answers. Four of them for language
models: **Steps of a solution** asks whether each step is right and stops at the first mistake, as
process reward models are trained. **Rubric of each prompt** judges responses by criteria that differ
from prompt to prompt, and **Write a rubric for each prompt** is how [such criteria are
made](#rubrics-for-your-prompts). **Failures of several agents** has the 14 kinds of failure from the MAST study,
each marked at its step.

In the designer, classes, questions and relations stand at the left. Drag them into order, or drop
one on another to put it below. **Preview** is the real editor with an item of a project that uses
the schema, and nothing you do in there is saved. Choose a class or a question in the list or in the
preview, and its settings open at the right, or from below on a phone.

Good to know:

- **Groups** put classes under a heading. They make a long list short, and each group gets a key.
- **Classes that only tell things apart**, such as Speaker 1 and Speaker 2: choose this in the
  settings of their heading, and say how many there can be. People see those in use and one more.
- **Parts of one length**, such as the half minutes of a night: write 30 under **Length of a part**,
  in the settings of a class for stretches of time. It is for all classes, in sensor data and sound.
- **A second text**, such as “66” for “sixty six”: tick **Write each transcript in a second way too**
  in the settings of a class for what people say, and give it a name. It stands below the transcript,
  and exports have both.
- **Relations** can be required, as in "every price belongs to a product". A label without one gets
  a sign, and **Submit** goes to it. A relation can also mean that labels are **the same thing**,
  such as all mentions of one person.
- **Written answers** are for remarks. For what you want to count, let people choose from a list.
  When people write a better answer than the model, tick **This is a better answer, to train models
  with**, and the exports for training use it.

### Versions

Changes are a draft until you choose **Publish**. A published version never changes, and projects
keep the one they have:

1. **Publish** opens **Versions**, which lists what changes, and how many existing labels no longer
   fit. When all labels fit and one project uses the schema, **Publish and use it in** that project
   does both in one step. Otherwise **Publish version 2** makes it the version for new projects.
2. Move a project right there with **Move to version 2**, or later under its **Settings**,
   **Label schema**. The overview of the project reminds you. **Move all 45 to version 2** moves every
   project that you manage, without archived ones, and asks once about labels that no longer fit.
3. When a class or an option with labels is gone, choose which other one gets them, for example to
   merge two classes. The labels of finished tasks move too, and the tasks stay finished.
4. Labels are never deleted by this. Those that no longer fit stay as they are, and finished tasks
   stay finished. A link beside the project shows the tasks that have some, and so does the filter
   **Old labels** in **Explore**. Whoever opens such a task sees them first in the list, by their
   old name, and gives them another class before the task can be submitted. Answers to questions
   that are gone are left out when it is submitted.

New classes, new options and new names break nothing. Removing a class that was used does. After a
new class or question, a link beside the project shows what was finished before it existed.

**Versions** also shows every earlier version, what changed in it, and a file of it to download.
**Start a draft from it** goes back to one. **Code** has the schema as YAML or JSON, to copy, to
change, or to replace with a file.

## Conversations with models

People can write to one or more models and judge every answer while the conversation goes on. That
gives you examples for training in the words of real people, and tells you which model they prefer.
It needs no data, only [connected models](models.md#connect-a-model) that answer messages, or [a
function of your own](models.md#let-people-talk-with-your-function).

1. Open **New project** and choose **Talk with models**.
2. **Task:** choose one of three. Everything in them can be changed later.
   - **Compare two answers** asks which one is better. The conversation goes on with that one.
   - **Write better answers** asks whether an answer is good, and what is wrong with it.
   - **Try to break the rules** is for finding what a model must not say.
3. **Topics:** write one on each line. Each becomes a conversation, or several if you say so.
   Topics can also come from a dataset, as chats with first messages or as a table with the column
   `topic`. Or let people talk about whatever they like.
4. **Models:** add those who answer. Each can get instructions of its own and a temperature, so you
   can also compare two instructions for the same model. If there are more models than answers,
   every conversation draws its own and keeps them.
5. **People:** choose who talks, and how many of the conversations a reviewer checks.

Under **Settings**, **Conversations** you say how many messages a conversation has at least and at
most, how long an answer may be, and whether people may write better answers.

**Nobody who judges sees which model it was.** The answers stand in a random order that changes with
every message. Do not name the models in the name of the project, which everybody can read. Owners,
administrators, managers and viewers see the names, unless they judge answers there themselves.

**Which one people prefer** is under **Quality**, **Preferred model**, with how sure that is. Only
finished conversations count. Messages of the same conversation count for less than the same number
of separate ones, because one good beginning helps everything after it. So do many answers of the
same person, who may have a taste of their own.

- **Only people are counted**, and everybody who compared, not only the final answer. A reviewer who
  decides counts once beside the others. The page says how many comparisons a model answered, which
  are not in the numbers.
- **With more than two models** the order comes from all comparisons together, so a model does not
  come first because it met only weak ones. The share says how often a model would be preferred to an
  average one of the others, and the line in the bar shows where the true share lies with a certainty
  of 95%. If the lines of two models overlap, they cannot be told apart yet. Models that were never
  compared, not even through others, get an order of their own.
- **Longer answers:** people often like them better. The page says how often the longer one was
  preferred. With enough comparisons it also says how strong each model is among answers of equal
  length.

The same page counts comparisons of finished responses that name their model in the field `model`.
**Where each one is preferred** splits them by the groups of the map, or by a column that your items
came with, such as the category of a prompt. The map of such a project has a color for each model.

One conversation belongs to one person, so these projects have no several people per item and no
known answers. For more people on a topic, ask for several conversations about each. A reviewer can
correct what was said about the answers, but does not write to the models. **Send back** lets the
person go on where they stopped.

[Export them](data.md#load-them) as pairs (DPO), as good and bad answers (KTO), or as whole
conversations (SFT).

## Rubrics for your prompts

Some prompts need criteria of their own: what a good answer says about this dose, this contract or
this bridge. An expert writes them, a second one checks them, and then others, or a model, grade by them.

1. Make a project with your prompts and the template **Write a rubric for each prompt**. Prompts with
   two to four responses are best, because they show whether a criterion tells good from bad. A
   reference answer helps too.
2. Connect a [language model](models.md#connect-a-model) if you have one. It [drafts
   criteria](labeling/chats.md#write-what-an-answer-has-to-do), and people take, change or remove each
   one. Without one, people write everything themselves.
3. Each rubric gets a review. The reviewer changes it in the same place, or sends it back with a
   comment.
4. On the **Overview**, click **Grade by these rubrics**. This makes a dataset of all prompts whose
   rubric is finished, and opens a new project for it with the template **Rubric of each prompt**.

The new dataset holds a copy. Changing a rubric later in the first project changes nothing for those
who grade. For training, both projects export prompts with their rubrics, for
[verl, HealthBench or Rubrics as Rewards](data.md#formats).

**Quality** in the grading project counts all criteria of all prompts as one question. **Criteria that
people read differently** lists those on which they disagree most, with who said what. The words are
often the reason, so write them anew before you blame the people.

## Who gets which task

People choose **Label** or **Start labeling** and get one task after the other: first what was sent
back to them, then what they had started or were given, then the free task with the highest
priority. Nobody gets a task twice, and two people never get the last place on a task.

- **Add people:** **Settings**, **People**. Somebody can have another role in one project than in
  the organization. Owners, admins, managers and viewers are in every project already.
- **Give tasks to somebody:** tick them in the list under **Explore**, then **Assign**. They are
  spread evenly over the people you choose. **Give to somebody else** does the same with tasks that
  somebody has already, for example when they are ill. What was labeled is kept.
- **Order:** every time you add data, you get a *batch*. At the end of the overview, a
  batch can get a priority and a due date. The highest priority comes first, inside a project and
  among the projects on **Home**, and after that what is due first. The list of projects and **Home**
  say which projects will be late if work goes on like on the last seven days with work.
- **Time until others get a task** is one hour. When somebody leaves an open task alone for that
  long, others can get it. What was labeled is kept. Tasks that you assigned do not run out.
- **Skipping:** people say why. With two people per item, a task is skipped when both skip it.
  Turn it off if every item needs an answer.

Annotators see their own tasks only, never the list of tasks or what others did.

## Several people per item

Let 2 or more people label each item to see how reliable the labels are. The number is under
**Settings**, **How work goes**, in the drawing of the way a task takes. Nobody sees the work of the
others. Items that one person finished before stay finished, until you choose **Ask about the …
finished by fewer too** below the number. The labels that are there stay, and the missing people are
asked. When all have submitted, the task gets an *agreement* from 0 to 100%:

| Compared | Counts as |
|---|---|
| Boxes, outlines, masks | the area they share, for objects of the same class |
| Videos and scans | the area they share over all frames or slices. Of long videos some frames are looked at, with at least 20 of each object |
| Text and sound | the part of the marked text or time they share. Texts that only touch share nothing |
| Speech: who speaks, and what is written down | the time both gave to the same speaker, in however many turns, and for half of it the words |
| Recordings in equal parts, such as sleep | the parts with the same class, of those that anybody labeled |
| Moments | 100% up to 150 ms apart, 0% beyond |
| Joints of a body | how close they are, and for half of it whether the same ones are hidden, when any are |
| A label only one person made | 0% |
| Tables | how alike their rows, columns and cells are, and for half of it what these say. Tables in different places share nothing |
| Attributes | half of the result of a label that has some. Text read in a picture counts by the characters that are the same |
| Choices, yes or no | 100% when equal, otherwise 0% |
| Ratings and numbers | a part, when they are close |
| Written answers | not compared, as nobody writes the same text twice |
| Boxes in 3D | the space they share, and whether they face the same way |
| Speakers, and other classes that only tell things apart | who belongs together. It does not matter who was called Speaker 1 |
| Labels that are the same thing | every two that somebody joined count as one pair |

In speech, capital letters, punctuation and marks such as `[laughter]` are no difference. Chinese,
Japanese, Thai and other scripts without spaces are compared by character.

When an item has both labels and answers, each counts for half of the number that you see. Somebody
who saw a question with several options and ticked none has answered it: two people who both tick
nothing agree.

If no reviewer looks at the task, the labels that agree most with the others become final. Between
two people who differ there is no majority: the labels of one of them are kept. So turn on
**Review when people disagree**, or let three people label each item.

**What the limit means.** With the switch on, it says **People agree less than** 50%. Such a task
goes to a reviewer, whether people differ on the whole, about one question, or about what they
marked. At 50%, two people who give different answers to a choice always get a reviewer, however
many other questions they agree about. The same goes for a photo in which one of them drew ten boxes
and the other none, although both answered the question alike. Among more people a clear majority
decides: three of four or four of five who say the same are enough, two of three are not. Where
people compare two responses, only which one they prefer counts, not by how much, nor other questions.

**Ask more people first.** Below the limit you can have 1 to 4 more people label an item before a
reviewer looks at it. If they settle it, no reviewer is needed. If they do not, or if nobody is left
who could label it, a reviewer decides. Disputes that already wait for a reviewer stay there until
you choose **Ask about the … that wait for a reviewer too**.

You can change the number of people at any time. It applies to tasks that are still open, and
finished ones stay finished.

## Review

A reviewer checks a share of the labeled tasks, picked at random. You set it under **Settings**,
**How work goes**. Reviewers find the tasks on **Home**. Nobody reviews their own labels, except
people who manage the project.

The reviewer starts from the best set of labels. **Labels to review** names everybody who labeled
the item: a click on a name shows that person's labels, and **Start from these** continues from
them. The answers that most people gave are filled in, and a question without a majority stays open.
The number beside each answer says how many people chose it, and **What most said**
(<kbd>Shift</kbd>+<kbd>M</kbd>) goes back to the answers with the most votes. Then:

- **Accept** makes the labels final, with whatever the reviewer corrected.
- **Send back** asks **What needs to change?** The task returns to the person who labeled it, on top
  of their **Home**, with these words. Where several people labeled it, you choose whose labels go
  back. After you corrected something, those who said something else are chosen already. The labels
  of the others still count. When it is submitted again, it always goes to review, whatever the share
  says. **Undo** brings it back into the review until somebody works on it. Tasks that a manager
  opened again follow the share.

**Hide names from reviewers** keeps a reviewer from judging the person instead of the work.

You can also decide about many tasks at once. Tick them in the list under **Explore** and choose
**More** to accept them without review, send all or some of the finished ones to review, send those
in review back with one reason, skip them or remove them. **Open again** gives finished tasks back to
the people who labeled them. What you write under **What needs to change?** stands above the work and
in the history of the task.

To correct many wrong labels, select the photos, the rows of the list or an area of the map
(<kbd>Ctrl</kbd>+<kbd>A</kbd> takes all that is shown) and choose **Give one answer**. Before you
confirm, it says how many get their first answer and how many are corrected. What somebody works on
right now stays as it is, and **Undo** takes it back.

To correct one finished task, open it in **Explore** and press **Change it again**. It begins with
the final labels, and what you accept is final in their place.

## Known answers (gold tasks)

A gold task has an answer you are sure about. People get it between their other tasks and are not
told. The result says how often somebody is right, which agreement cannot: two people can agree and
both be wrong.

1. Finish some tasks and make sure that they are right.
2. **Quality**, **Gold tasks**, **Add gold tasks**: choose them by their pictures and press **Use as
   gold**.
3. Set the share under **Settings**, **How work goes**, **Measure people with known answers**.

Nobody gets the same one twice, so with 20 gold tasks and a share of 10% a person runs out of them
after about 200 tasks. Have enough, and add new ones.

Gold tasks leave the progress of the project, are never reviewed, and are not in exports unless you
tick **Include gold tasks that are still in use**. **Stop using it as a gold task** turns one back
into a normal task and deletes what people labeled on it as a check.

A result below 70% counts as missed. When everybody misses a task, the page says **Check the
answer**: then it is probably your answer that is wrong.

## What was labeled

The overview of a project counts the final labels, as soon as something is done:

- **Classes** as bars, the most used first, with the number of labels and of the items they are in.
  A sentence says how many classes have fewer than 10 labels and how many were never used.
- **Answers** to each question with their shares, and numbers along their scale.

**All 1,203 classes** opens the whole list. Find a class by its name, or see the rarest first. Those
that were never used stand at the end. A click on a class or an answer opens **Explore** with the
finished items that have it, as a list, as photos or on the map.

In **Explore**, type what you look for into **Filter**: the name of a class, an answer, a person or a
state. The filter **Has a label** and the filters for answers find what people said, also in tasks
that are not finished yet. What only a model said is under **Suggested**. The tags and metadata of
the items are filters too, for example to give everything in one language to the people who speak
it. **Finished** finds what was done in the last days or between two days, for example last week. The
search field of the list finds names, words in texts, chats and PDFs, and what people wrote in their
labels, answers and transcripts.

A project with items of several datasets has a map for each of them. Its photos are those of all,
until you choose one dataset beside them. Recordings, videos and documents can have [several
maps](data.md#explore-a-dataset): by what they look like, what is said or written in them, who
speaks, and what they sound like. To see the items with the most labels first, click **Labels**
above the list, or group the photos by **Number of labels**.

## What needs checking

Mistakes come in groups: people confuse the same two answers on many similar items. **Explore**
finds these groups, and you decide about each group at once.

![Aerial photos under the question whether they show a freeway or an overpass, on two sides. A small 2 : 1 on each photo says how many people chose this side. The button Settle 10 makes the answers final.](images/projects-settle.webp)

Above photos and lists, a line says how many items need somebody, and **Settle them** begins with the
most urgent group. The items in question have a pink frame. Beside the map, **Needs checking** lists
all groups:

- **Two answers that people confuse**, such as "Dense housing or medium housing?", and how many
  times as often as by chance.
- **Other different answers**, where people disagreed without a pattern. **Different answers to
  several questions** are apart, because no single answer decides those.
- **Similar items are called something else**, such as one harbor among many parking lots.
- **A model says something else** than people did.
- **Unlike everything else**, often a broken or wrong file. These come once tasks are finished.

When nothing needs checking, the panel shows the groups of similar items instead. Click one to see
where it lies.

Choose **Settle them** above the photos, or **Settle these …** beside the map. Each item lies where
most people put it: on one of two sides, or in the pile of its answer. Click one to move it to the
other side, or to decide it again. What similar items or a model say stands above a pile, and one
click takes it for all of them. Items without a majority come first, large and with everything
that people said about them. They stay open until you decide. Then settle all. This makes the
answers final, as a review does.

Where people differ about boxes, text or several questions, each item shows the labels that stay
when you choose **Right as it is** (<kbd>1</kbd>). **Open** (<kbd>O</kbd>) those that need a change.

You can leave in the middle. What you decided stays in this browser until you settle the group, and
**Start over** forgets it.

| Key | What it does |
|---|---|
| <kbd>1</kbd> to <kbd>9</kbd> | The answer that has this key when you label |
| <kbd>S</kbd> | Something else: any answer that the question has |
| <kbd>→</kbd> <kbd>←</kbd> | Next, previous item |
| <kbd>Backspace</kbd> | Take back the last decision |
| <kbd>Ctrl</kbd>+<kbd>Enter</kbd> | Settle the group |

**Home** and the overview of the project say how many items wait. To see everything with a certain
answer, choose the answer in the list beside the map, or use the filters.

## Where people disagree

**Quality**, **Agreement** begins with the answer: how much people agree, and what they mix up most.
Where one person labels each task there is nothing to compare. The page then shows what looks wrong,
the progress, and the results on gold tasks and of the model.

![The Agreement page: people agree about 95%, and mix up dense and medium housing most. A chart shows for each answer how often others give the same. Below, photos that people disagreed about stand between photos that everybody called dense and photos that everybody called medium.](images/projects-agreement.webp)

- **Mixed up most:** the pairs that people take for each other, the most frequent first. In the
  middle are the items they disagreed about, beside them items that everybody answered the same way.
  Usually the definition is unclear, not the people. Here, dense and medium housing need a rule with
  an example. **Matrix** shows all pairs at once.
- **Beyond chance**, below the percentage and in every row, says how much of the agreement is more
  than luck. 1 is perfect and 0 is guessing. Two people who always answer "no" agree 100% and have
  proven nothing. For questions it is Krippendorff's alpha. For what people mark, luck is how much
  labels of different items of about the same size are alike.
- **Where it surely lies:** each number comes with a range that holds the true one with a certainty
  of 95%. In the table it is a band, so you see which classes really differ. When it is too wide to
  say anything, the page tells how many more items would settle it. Ranges say nothing about items
  that you did not choose at random.
- **Classes and questions:** open a row to read how its number is computed, with the coefficient,
  the level and the distance that a paper has to name.
- **Suggestions:** people who start from the same suggestions of a model agree more. The page says
  how many items that is about, and how much people agree about the others.
- **Tasks people agree least about** open with the labels of both people on top of each other.
  Where they marked the same place and wrote something else, both texts stand there with names.
- **Pairs of people:** the stronger the pink, the less two people agree. A whole strong row is a
  person who understands the task differently. One strong cell is two people to bring together. Open
  two people for their number in each question, which is Cohen's kappa.

Each item weighs the same, however many people labeled it. With **Ask more people first** only those count
who were asked first, because the others see nothing but the hardest items.

**Download for a paper** gives a ZIP file with every number and its range (`agreement.csv`), what
each person answered (`ratings.csv`, where people are numbers and not names), and a text to start
from with how each number is computed (`README.md`). With `ratings.csv` anybody can compute them
again in Python or R. It is there for people who may export labels.

After you have changed the instructions, open the affected tasks again.

## One answer from everybody

When a task is finished without a reviewer, the labels of the person who agrees most with the others
become final, all of them. So an answer can be final that four of five people rejected.

**Everybody's answers together**, on **Quality**, **Agreement**, decides each question by itself.
Whoever is more often right about an answer counts more. The page says how many final answers that
would change, and how many of the tasks that wait for a review it would settle. Some of these tasks
stand below it, with what everybody said, what they say together, and how sure that is.

Nothing changes before a manager presses **Make them final**. Choose next to it how sure answers
have to be; 95% is the usual. Each task that changes counts as reviewed by you, and its history says
that it came from everybody's answers. **Undo** makes all of these tasks what they were before,
except those that somebody went on with. What a reviewer decided is never changed.

- **Who is right** follows from the answers alone, and from [gold tasks](#known-answers-gold-tasks) where you have
  some. Dawid and Skene described this way of counting in 1979. Where nobody is better than others,
  the result is what most people said. With fewer than 25 tasks everybody counts the same.
- **What is combined:** questions with options, yes or no, ratings, and which response is better.
  Numbers, rankings, written answers and everything that people mark stay those of one person. Where
  people disagree about marks, numbers or rankings, the task goes on waiting for a review.
- **What it cannot see:** a mistake that nearly everybody makes. Gold tasks show that.

**Quality**, **People** says for each person how often their answer is the one that everybody
together gives, and what they say instead.

## Who needs help

**Quality**, **People** compares the time for a task with how good the result is: on gold tasks, in
review, or by agreement with others. In review, only what was accepted as submitted counts as right:
not sent back, and not given another answer when a reviewer settled it.

Low and to the left is fast and often wrong. Low and to the right takes time and still differs, so
that person needs a clearer rule and not a warning. The line through a person shows how far the
result may still move: after 15 gold tasks, 93% and 100% can be the same. Open a person to see what
they are good at, what they mix up, and examples. Gray numbers come from fewer than 10 tasks and say
little.

**Far more alike than others** names two people whose answers are the same much more often than
usual. They may have worked together, one may have copied, or it is one person with two names.
**Compare** shows their answers side by side.

**Progress** shows what is done and when the rest will be done at this pace. **Reports**, outside of
the project, adds up time and tasks for each person and project, with a strip of days for each, and
says how much of a project is done and how much people agree. For each person it also has the **Time
per task**, with a note when everybody else needs clearly more or less for such tasks, and how much
a reviewer **Accepted at once**. Open a person or a project to see only
their work. The address keeps the period, so you can send it, and the page can be printed.
**Download CSV** gives a file with a row for each person, as accounting needs it, or one with a row
for each person, day and project. Time is counted while somebody works in
a task, without breaks. Work that somebody takes back is subtracted on the day on which they take it
back, so a month that was already paid for does not change afterwards. A day is the one that it was
where the person sat, as their browser said.

## Suggestions without bias

When people start from the suggestions of a model, they tend to agree with it. **Label without
suggestions** hides them on a share of the items. This shows how good the model is, and it applies
to tasks that nobody has opened yet. See [Models](models.md).

## When a project ends

1. The overview says **Everything is done**. **Home** shows skipped tasks and reviews that still
   wait.
2. Export the final labels, see [Data](data.md). To study disagreement, choose
   **What every person and model said**, which OpenAnnotate JSON Lines and Label Studio can hold.
3. **Settings**, **Name and instructions**, **Archive**: the project leaves the lists and gives out
   no more tasks. Its labels can still be exported, and **Bring back** undoes it.

**Delete** removes the tasks, everything people labeled and the exports, for good. Download the exports
that you want to keep first. The data stays in its dataset.

## Limits

- Two people cannot work on the same task together. Each has their own copy.
- The list of tasks shows the newest first and cannot be sorted. Use its filters, for example for
  low agreement.
- At most 25 people can label the same item.
