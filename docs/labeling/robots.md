# Label what robots did

For episodes that a robot is trained with: what it did when, in words, whether it worked, and which
episodes are worth learning from. Datasets of [LeRobot](https://github.com/huggingface/lerobot) come
in as they are, and go back with your labels.

![An episode of a robot arm with two cameras above the position of every joint. It is cut into subtasks, and the next one is about to get its name.](../images/label-robot.webp)

## Label an episode

1. Press <kbd>Space</kbd>. The cameras play, and the cursor moves through the channels with them.
2. When the next subtask begins, press <kbd>N</kbd>. The one before ends there, so nothing is left
   out between them. You can press it while the episode plays.
3. Give it a name. Those that were used before in this project are offered, the most frequent first:
   press the digit beside one. For another name press <kbd>Enter</kbd>, write it, and press
   <kbd>Enter</kbd> again.
4. Press <kbd>Q</kbd> to answer whether the robot did its task, and whether a robot should learn from
   it. Say no where it hesitates, takes detours, or a camera does not show what happens. Then submit.

- **Correct an edge:** drag it. Where two subtasks touch, both move. Hold <kbd>Alt</kbd> to move only
  one.
- **Look closely:** point at the channels, and the cameras show that moment. <kbd>,</kbd> and
  <kbd>.</kbd> go one frame back and on.
- **One camera large:** click it, or press <kbd>Shift</kbd> and its number. Again makes it small.
  Drag the line below the cameras to give them more or less room.
- **Name it later:** <kbd>Esc</kbd> closes the names. <kbd>Enter</kbd> opens them for the subtask that
  is selected.
- **Commanded and measured:** the line called *commanded* is what a joint was told to do. It lies over
  what the joint did, so you see where it was stopped, for example by a brick in the gripper.

On a phone there is one camera at a time. Swipe to the next one.

Everything else is as for other [measurements over time](time-series.md), except <kbd>Space</kbd>,
which plays here. <kbd>Page down</kbd> and <kbd>Page up</kbd> go to the next part of a long recording.

| Keys | What they do |
|---|---|
| <kbd>Space</kbd> | Play, stop |
| <kbd>,</kbd>, <kbd>.</kbd> | One frame back, on |
| <kbd>&lt;</kbd>, <kbd>&gt;</kbd> | Half, double the speed |
| <kbd>N</kbd> | The next one begins here |
| <kbd>1</kbd> to <kbd>9</kbd> | Take a name that is offered |
| <kbd>Enter</kbd> | Write a name, or name what is selected |
| <kbd>S</kbd>, <kbd>J</kbd> | Split at the cursor, join with the next one |
| <kbd>Shift</kbd>+<kbd>1</kbd> to <kbd>9</kbd> | Make a camera large |

## Bring in a dataset

Versions 2.1 and 3 can be read, wherever they are:

- **From the Hugging Face Hub:** in a dataset choose **Add data**, **Hugging Face Hub**, and enter the
  name, such as `lerobot/svla_so101_pickplace`. The videos are read from there when they are needed.
- **From a folder:** drop it on the page, or send it with the command line, which is better for many
  gigabytes:

  ```sh
  openannotate upload my-robot/ --to "Pick and place" --limit 50
  ```

- **From Python:** `dataset.add("my-robot/", limit=50)`
- **From a ZIP**, or from [a bucket that is connected](../data.md#use-files-in-a-bucket).

You can say how many episodes you want. Every episode becomes an item with the names of its joints,
its cameras, the task, the robot and its number. Subtasks that are in the dataset already come in as
suggestions to check.

Then create a project. **Robot episodes** is chosen for you: subtasks, mistakes, moments of contact,
whether it worked, and whether it is a good example.

Datasets that keep their pictures inside of the tables have to be converted first. The page then says
which command of LeRobot does that. MCAP files and ROS bags cannot be read.

## Train with the result

Open **Export** and choose **LeRobot**. Under **Episodes that are no good example** choose the question
whose *No* leaves an episode out. The others get new numbers without a gap.

![The export to LeRobot, which can leave out the episodes that are no good example.](../images/export-robot.webp)

The file has the folders `data` and `meta` of your dataset, and not the videos, which did not change.
Put them in the place of the old ones in a copy of the dataset. The `README.txt` in it says so step by
step. Then load it as before:

```python
from lerobot.datasets.language_render import active_at
from lerobot.datasets.lerobot_dataset import LeRobotDataset

data = LeRobotDataset("me/episodes", root="episodes")
frame = data[0]
active_at(
    float(frame["timestamp"]), persistent=frame["language_persistent"], style="subtask"
)["content"]  # "reach for the brick"
```

A dataset of version 2.1 goes back as version 2.1. That version knows no language, so each frame has
the number of its subtask in `subtask_index`, and `meta/subtasks.jsonl` has the names. When episodes are
left out, the videos need new names, and the `README.txt` has the lines of Python that do it.

Mistakes and moments of contact are in `marks.jsonl`, with their start and end in seconds.

## Your own recordings with cameras

Any recording over time can have videos beside it, such as a person with sensors on a treadmill. Write a
JSON Lines file with a row for each recording, next to the files that it names:

```json
{"id": "walk-1", "url": "walk-1.csv", "beside": [{"name": "Front", "uri": "front-1.mp4"}, {"name": "Side", "uri": "side-1.mp4", "start_ms": -5000}]}
```

```sh
openannotate upload walks.jsonl --to "Walks"
```

`start_ms` says when in the video the recording begins. Here the side camera began five seconds after the
recording, and its place says so until then. From Python, `dataset.add` takes such rows too, with the
paths of the files or addresses. Give the table itself, and not the folder or a ZIP with it: there, each
video becomes an item of its own.
