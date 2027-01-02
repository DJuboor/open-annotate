# Label point clouds and drives

Choose a class and click an object. A box is fitted to it. If that does not work, drag from the back
of the object to its front, move sideways and click. Check which way the front points: it is a
guess from the last boxes and the side of the street, and <kbd>X</kbd> turns it around. The bar below
the scan has its class, its attributes and its size. Click the size to type exact numbers.

![A drive in the editor: a street scan with a box around each car, truck and pedestrian, the picture of the left camera with the same boxes, the selected cyclist from three sides, and a timeline.](../images/label-drive.webp)

Drag with the right mouse button to turn the view, and with the middle one to move it. The wheel
zooms. When a box is selected, three small views show it from above, from the side and from the
front, with handles for exact work.

- **Nothing forgotten:** points inside boxes have the color of their class. The list says how far each
  box is from the sensor, like the rings in the scan, or that it has no points. Before you submit a
  box without a single point, you are asked whether it is meant.
- **The cameras:** when a scan comes with pictures and their calibration, one is shown beside the scan
  with the boxes drawn in it. It moves closer to the selected box, and <kbd>P</kbd> hides and shows
  it. Click an object in the picture, where it is often easier to recognize, and its box is fitted
  in the scan. A ring marks the place under the pointer in the other view.
- **Several cameras:** you see the one that has the best view of the selected box, or else of the
  place under the pointer. To stay with one, choose it in the corner of the picture or press
  <kbd>Shift</kbd>+<kbd>P</kbd>.

This needs a browser with hardware acceleration.

## Drives

A drive is one item with a time line. How to add one is described in [Data](../data.md#drives).

1. Click an object to give it a box, then press <kbd>A</kbd>. The box follows the points of the
   object through the scans. <kbd>Esc</kbd> stops it.
2. Go on with <kbd>→</kbd> and correct the box where it drifts. Each correction is a keyframe, and
   between keyframes the box moves evenly through the world.
3. Press <kbd>H</kbd> where the object is hidden, and <kbd>W</kbd> where it is gone.

An object has one size: changing it in one scan changes it in all. <kbd>G</kbd> fits the box to the
points of all scans in which it was placed. Under **How things look**, below at the right, **Scans
around** draws up to ten neighbors on each side as well, when the positions of the sensor are known. Those between two
labeled scans, such as the sweeps of nuScenes, count too.

Attributes can change along the way, such as whether a car moves. The first value you choose holds in
every scan. To change it later, go to the scan where it changes and choose the other one: it holds
**from here on**.

### The whole drive at once

<kbd>Shift</kbd>+<kbd>V</kbd> shows all scans added up in the world. Curbs, poles and lanes become
visible, and so does every parked car. Click one, and its box holds for all scans that see it: one
box instead of 200.

- Change the box of something that stands still, and it changes in every scan. The same goes for its
  attributes. What moved less than a meter counts as standing still.
- Things that moved leave a streak. Once they have a box, their points are left out.
  <kbd>Shift</kbd>+<kbd>O</kbd> shows them again. To label what moves, go back to one scan.
- The picture of the camera belongs to the scan in the time line. Select a box that it does not show,
  and the drive goes to the scan with the best picture of it.
- Large drives are thinned evenly, to at most 2 million points. Points more than 80 m from the
  scanner, points of the vehicle itself, and scans that nobody labels are left out.

Drives need the positions of the scanner for this. In drives that were added before this view
existed, a manager gets it by choosing them in the dataset and **Prepare again**.

### Pictures at speed

Cameras do not fire when the scanner does. At 100 km/h, 40 ms are 1.1 m. When a drive says
[when each picture was taken](../data.md#drives), boxes are drawn where the objects were at that
moment: the way of the car comes from its positions, and that of an object from its keyframes around
the scan. A box with a single keyframe counts as standing still, so follow moving objects before you
judge their box in the picture. Lenses that bend lines bend the edges of boxes as well.

## Keys

| Keys | One scan | In a drive |
|---|---|---|
| <kbd>V</kbd>, <kbd>B</kbd> | Select, box | The same |
| <kbd>G</kbd> | Fit the box to the points | The same |
| <kbd>X</kbd>, <kbd>Shift</kbd>+<kbd>X</kbd> | Swap front and back, swap length and width | The same |
| <kbd>Q</kbd>, <kbd>E</kbd> | Turn left, right by 1° | The same |
| <kbd>↑</kbd>, <kbd>↓</kbd> | Forward, back by 5 cm | <kbd>Alt</kbd>+<kbd>↑</kbd>, <kbd>Alt</kbd>+<kbd>↓</kbd> |
| <kbd>←</kbd>, <kbd>→</kbd> | To its left, to its right | <kbd>Alt</kbd>+<kbd>←</kbd>, <kbd>Alt</kbd>+<kbd>→</kbd> |
| <kbd>W</kbd>, <kbd>S</kbd> | Up, down | <kbd>Alt</kbd>+<kbd>W</kbd>, <kbd>Alt</kbd>+<kbd>S</kbd> |
| <kbd>Alt</kbd>+<kbd>↑</kbd>, <kbd>Alt</kbd>+<kbd>↓</kbd> | Longer, shorter | With the handles |
| <kbd>Alt</kbd>+<kbd>→</kbd>, <kbd>Alt</kbd>+<kbd>←</kbd> | Wider, narrower | With the handles |
| <kbd>Alt</kbd>+<kbd>W</kbd>, <kbd>Alt</kbd>+<kbd>S</kbd> | Taller, lower | With the handles |
| <kbd>Tab</kbd>, <kbd>Shift</kbd>+<kbd>Tab</kbd> | Go to the next, previous box | The same |
| <kbd>Delete</kbd> or <kbd>Backspace</kbd> | Delete | Delete in all scans |
| <kbd>Ctrl</kbd>+<kbd>C</kbd>, <kbd>Ctrl</kbd>+<kbd>V</kbd> | Copy, paste at the pointer, also in the next task | The same |
| <kbd>Ctrl</kbd>+<kbd>D</kbd>, <kbd>Ctrl</kbd>+<kbd>A</kbd> | Duplicate, select all | The same |
| <kbd>T</kbd> | See the scan from above | The same |
| <kbd>P</kbd>, <kbd>Shift</kbd>+<kbd>P</kbd> | Show or hide the picture of the camera, look through the next camera | The same |
| <kbd>F</kbd>, <kbd>Shift</kbd>+<kbd>F</kbd> | Show the whole scan, go to the selected box | The same |
| <kbd>+</kbd> or <kbd>=</kbd>, <kbd>-</kbd> | Zoom in, out | The same |
| <kbd>[</kbd>, <kbd>]</kbd> | Smaller, larger points | The same |
| <kbd>I</kbd> | Color the points by something else | The same |
| <kbd>O</kbd> | Hide or show all boxes | The same |

With <kbd>Shift</kbd>, turning goes in steps of 10°, and moving and resizing in steps of 50 cm.
<kbd>Q</kbd> turns a selected box. To answer questions, press <kbd>Esc</kbd> first, then
<kbd>Q</kbd>.

These are for drives only:

| Keys | What they do |
|---|---|
| <kbd>Shift</kbd>+<kbd>V</kbd> | Show the whole drive, or one scan |
| <kbd>Shift</kbd>+<kbd>O</kbd> | In the whole drive, show or leave out what moved |
| <kbd>→</kbd>, <kbd>←</kbd> | Next, previous scan |
| <kbd>Space</kbd>, <kbd>J</kbd>, <kbd>K</kbd>, <kbd>L</kbd> | Play and pause, as in a [video](video.md#keys) |
| <kbd>↓</kbd>, <kbd>↑</kbd> | Next, previous keyframe |
| <kbd>Home</kbd>, <kbd>End</kbd> | First, last scan |
| <kbd>A</kbd> | Follow the object through the scans |
| <kbd>H</kbd> | Hide it from here, or show it again |
| <kbd>W</kbd>, <kbd>Shift</kbd>+<kbd>W</kbd> | End the track here, continue it to the end |
| <kbd>Y</kbd>, <kbd>D</kbd> | Copy the last keyframe here, delete this one |
| <kbd>Z</kbd>, <kbd>Shift</kbd>+<kbd>D</kbd> | Move the scans around it too, clear the keyframes that nobody needs |
| <kbd>Shift</kbd>+<kbd>T</kbd>, <kbd>U</kbd> | Split the track here, join selected tracks into one |
