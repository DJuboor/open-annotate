# Label images

The tools that the classes of your project allow are on the left. The tool and the class stay for
the next task. Keys that work in every editor are on [Label](../labeling.md#keys-in-every-editor).

![A photo of a winter street in the editor, with dashed boxes around people and cars that a model suggested. One is selected.](../images/label-image.webp)

## Tools

- **Select** <kbd>V</kbd>: click a label. Drag the edge of a box, or a point of a body, to correct
  it at once.
- **Box** <kbd>B</kbd>: drag, or click two corners. <kbd>Shift</kbd> makes a square, <kbd>Alt</kbd>
  draws from the middle.
- **Outline** <kbd>P</kbd>: click points or draw freely. Click the first point or press
  <kbd>Enter</kbd> to close it. To correct it, choose **Select**: drag a point, or drag an edge to
  add a point. <kbd>Alt</kbd> and a click removes one.
- **Smart select** <kbd>W</kbd>: click a thing, or drag a box around it, and a model finds its edge.
  Press <kbd>Enter</kbd> to keep it. The model comes with the installation and runs in your browser.
- **Brush** <kbd>M</kbd>: paint over one thing. Hold <kbd>Alt</kbd> to erase. Press <kbd>Enter</kbd>
  before you paint the next thing. A stroke that begins on a mask of the same class goes on with it.
- **Line** <kbd>L</kbd>: click points. <kbd>Enter</kbd> or a double-click ends it.
- **Keypoints** <kbd>K</kbd>: click the points in the order you are asked for. The right button, or
  <kbd>Alt</kbd> and a click, marks a point as hidden, also later. <kbd>Tab</kbd> leaves out a point
  that is not in the picture. The left side is blue and the right side is orange, so you notice when
  they are swapped.
- **Table** <kbd>T</kbd>: drag a box around a table on a photo or a scan, then add its lines and type
  what the cells say, see [Tables](documents.md#tables).

Shapes can go beyond the edge of the picture if the class allows it. A right click on a label offers
more, such as turning a mask into an outline, or choosing among labels that lie on top of each
other.

## Let it find everything first

**Find everything** (<kbd>Shift</kbd>+<kbd>G</kbd>) puts boxes around the everyday things that your
classes name. It is in the bar below while nothing is marked, and always under the sparkle among the
tools. <kbd>Enter</kbd> keeps what was found, <kbd>Backspace</kbd> removes it, and both go to the next
one. See [what it is good at](../models.md#find-everything-with-the-built-in-finder).

## Mark one, get the others

When a picture is full of the same thing, mark one and click **Find the rest** in the bar below, or
press <kbd>Shift</kbd>+<kbd>J</kbd>. A model looks for everything like it, in the same class and shape.

![A photo of a motorway. One car was marked by hand, and ten more things have boxes. The bar below it says Car, 10 more, with a slider from fewer to more and the button Keep 10.](../images/find-rest.webp)

1. Move the slider toward **Fewer** or **More** until most of it is right. The arrow keys do the
   same.
2. Click what is wrong to take it away, like the motorcycle in this photo. Click what is missing to
   add it.
3. Press <kbd>Enter</kbd> to keep them, or <kbd>Esc</kbd> to forget them.

Things that are labeled already are not found again. If you go on without deciding, what was found
stays as suggestions.

**Without an example:** choose a class that has no label yet and press the same keys. The model goes
by the name of the class then, so it needs a name that says what the thing is, such as "red apple".

It works best for things that stand apart. Expect to correct a lot where they are packed together or
have no common name, such as cells under a microscope. The model runs in your browser if the
computer has a graphics card that it can use, or on a [model
server](../models.md#find-the-rest). Without either, you do not see the tool.

## Say more about each label

Press <kbd>A</kbd> to go through the labels one by one. The first one comes into view, digits set
its attributes, <kbd>Tab</kbd> goes to the next, and <kbd>Esc</kbd> stops. Where a text is asked, you
type it right away, <kbd>Enter</kbd> goes to the next label, and the digits work with <kbd>Alt</kbd>
held, or Control on a Mac. For the label you have just drawn, the keys stand on its choices, such as
<kbd>Alt</kbd> with <kbd>4</kbd>. If it needs a text, type it as soon as it is drawn, and press
<kbd>Enter</kbd>.

If people in a crowd cannot be told apart, draw one box around them and press <kbd>G</kbd>.

## Say what is not there

Some projects ask which classes are not in the picture, because a model learns from that too. Press
<kbd>C</kbd>, type the name and press <kbd>Shift</kbd>+<kbd>Enter</kbd>. The field stays open for
the next class. If the class was chosen already, <kbd>N</kbd> does the same. With labels of the
class in the picture, <kbd>N</kbd> says that not every one is marked.

Press <kbd>U</kbd> to darken what is labeled and see what you missed.

## Very large pictures

A mosaic from a drone or a slide of a microscope opens like a map. Turn the wheel or pinch to zoom,
hold <kbd>Space</kbd> and drag to move. It is always as sharp as the file. That is so for pictures
from 25 megapixels on, and for maps from 4,000 pixels a side on. When you open a task again in the
same browser, the picture is where you left it.

- **Where you are**: the small picture in the corner shows the whole and a frame around what is on
  the screen. Click a place in it to go there.
- **What is left**: parts that you have not looked at closely are dark in the small picture. Press
  <kbd>Shift</kbd>+<kbd>Y</kbd>, or the button below it, for the next one, row by row at your zoom.
  The empty glass of a slide is left out. Close means a zoom of 25% or more. It is kept with your
  work, so you go on tomorrow where you stopped. If something is left of a map, a slide or a picture
  of more than 100 megapixels when you submit, you are asked once.
- **Sizes**: on a picture that says where it is, labels are measured in meters and hectares, and the
  corner below shows the degrees at the pointer. On a slide they are millimeters and micrometers.
- **Models**: Smart select works at every zoom. **Find everything** and connected models look only
  at what is on the screen.

## Keys

| Keys | What they do |
|---|---|
| <kbd>V</kbd>, <kbd>H</kbd> | Select, move the picture |
| <kbd>W</kbd>, <kbd>M</kbd> | Smart select, brush |
| <kbd>Shift</kbd>+<kbd>J</kbd> | Find the rest: everything like the selected label |
| <kbd>B</kbd>, <kbd>P</kbd> | Box, outline |
| <kbd>L</kbd>, <kbd>K</kbd> | Line, keypoints |
| <kbd>[</kbd>, <kbd>]</kbd>, <kbd>E</kbd> | Smaller brush, larger brush, erase |
| <kbd>Enter</kbd> | Finish drawing |
| <kbd>S</kbd> | Snap to other labels, on or off |
| <kbd>Esc</kbd> | Cancel, or select nothing |
| <kbd>Delete</kbd> or <kbd>Backspace</kbd> | Delete, or take back the last point |
| <kbd>Tab</kbd>, <kbd>Shift</kbd>+<kbd>Tab</kbd> | Next, previous label |
| <kbd>A</kbd> | Go through the labels one by one |
| <kbd>Alt</kbd>+<kbd>1</kbd> to <kbd>Alt</kbd>+<kbd>0</kbd> | Set the attributes of the selected label |
| <kbd>G</kbd> | A crowd, not one object |
| <kbd>N</kbd> | The class is not in the picture, or not every one is marked |
| <kbd>Ctrl</kbd>+<kbd>C</kbd>, <kbd>Ctrl</kbd>+<kbd>V</kbd> | Copy, paste. Pasting also works in the next task |
| <kbd>Ctrl</kbd>+<kbd>D</kbd>, <kbd>Ctrl</kbd>+<kbd>A</kbd> | Duplicate, select all |
| <kbd>J</kbd> | Join selected areas of one class into one |
| <kbd>X</kbd> | Cut the last selected area out of the others. With a skeleton: swap left and right |
| <kbd>T</kbd> | Turn the front of a turned box to the next side |
| <kbd>O</kbd>, <kbd>Shift</kbd>+<kbd>O</kbd> | Hide or show all labels, hide all but the selected one |
| <kbd>U</kbd> | Darken what is labeled, to find gaps |
| <kbd>F</kbd>, <kbd>Shift</kbd>+<kbd>F</kbd> | Show the whole picture, zoom to the selection |
| <kbd>+</kbd> or <kbd>=</kbd>, <kbd>-</kbd> | Zoom in, out |
| <kbd>Shift</kbd>+<kbd>Y</kbd> | In a very large picture, the next part you have not looked at closely |

The arrow keys move a selected label by one pixel, with <kbd>Shift</kbd> by ten. When nothing is
selected they move the picture. You can also hold <kbd>Space</kbd> and drag it.

**Without a mouse**, <kbd>Shift</kbd>+<kbd>B</kbd> puts a box in the middle of what you see. Move it
with the arrow keys, and hold <kbd>Ctrl</kbd> with them to make it larger or smaller. Outlines, masks
and keypoints are drawn with a mouse, a pen or a finger, or come from a model.
