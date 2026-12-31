# Label medical images

Outline an organ on a few slices. The slices between them are filled in while you draw. To go
further, press <kbd>A</kbd>: the outline is followed up and down until the organ ends. Then go
through the slices and correct it where it is wrong.

![A CT of the abdomen in the editor, with the liver, the stomach and a kidney marked. Two smaller planes and the organs as solid things stand beside the slice, and colored bars show on which slices each organ is.](../images/label-scan.webp)

OpenAnnotate is for making data to train and test models. It is not a medical device, so do not use
it for diagnosis or treatment.

How to add scans, and what happens to the names of patients in them, is described in
[Data](../data.md#medical-images).

## See what you are looking for

- **Go through the slices** with the wheel, with <kbd>↓</kbd> and <kbd>↑</kbd>, or on the bar beside
  the picture. The bar shows which slices hold which labels. Small squares are slices that somebody
  drew on.
- **Gray values:** hold the right mouse button and move sideways for more or less contrast, up and
  down for brighter or darker. <kbd>Shift</kbd>+<kbd>1</kbd> to <kbd>Shift</kbd>+<kbd>9</kbd> choose
  soft tissue, lung, bone and what else fits the scan. <kbd>Shift</kbd>+<kbd>0</kbd> uses what is in
  view. Your choice stays for the next scan.
- **The value under the pointer** is at the bottom right, in Hounsfield units for CT.
- **Three planes:** the two others are beside the slice, with lines where you are. Click in one to go
  there. <kbd>Z</kbd> makes another one large and leads back to the slices, and so does taking a tool.
  You draw in the slices of the file, and labels show in all three.
- **As solid things:** below the planes is what is marked, seen from the front. Drag to turn it. A
  slice that was forgotten or went wrong shows as a step.

## Not every slice by hand

1. Choose a class and outline it in the first slice where you see it, with <kbd>P</kbd> or the brush
   <kbd>M</kbd>.
2. Go down about ten slices, or to where its shape changes, and outline it again. The slices between
   are filled in.
3. Go on to the last slice. <kbd>.</kbd> and <kbd>,</kbd> go through the slices you drew on.
4. Look at the ones between. Painting on one makes it yours, and its neighbors change with it.

**Following** needs one outline only. Draw the thing where it is largest and press <kbd>A</kbd>. Each
next slice is found by its gray values, its edges and where it was before. It stops where the thing
ends or cannot be told from what is beside it. Correct a slice, and those after it are followed
again. If it stopped too early, draw it on the next slice, and it goes on.

It works well for organs that stand out, such as the liver and the kidneys. For the stomach, the
pancreas and vessels, outline more slices. We measured both against the masks of experts:

| CT of [TotalSegmentator](https://doi.org/10.5281/zenodo.10047263) | Every slice drawn | Some drawn, others filled in | One drawn, others followed |
|---|---|---|---|
| Liver, 48 slices | 60 outlines, Dice 0.963 | 7 outlines, 0.953 | 1 outline, 0.941 |
| Right kidney, 52 slices | 52 outlines, 0.925 | 6 outlines, 0.887 | 1 outline, 0.881; one corrected, 0.924 |
| Spleen, 28 slices | 26 outlines, 0.937 | 5 outlines, 0.919 | 1 outline, 0.846; one corrected, 0.880 |

A script drew these in the browser along the outlines of the experts, with a hand that wavers by
about a pixel. So also the first column does not reach 1.

The panel says of each slice whether somebody drew it, and exports in OpenAnnotate JSON Lines say
`computed` for the others.

**Gray values help to paint.** Press <kbd>U</kbd> with the brush, and it leaves out what is darker or
brighter than what you chose. **Similar values**, <kbd>T</kbd>, takes everything of one gray that
hangs together around a click. Pull from the middle of the thing to its edge to keep it from
running into its neighbor.

## Measure

Use a class for lines. Press <kbd>L</kbd> and pull from one end to the other: the length is in
millimeters. For the longest and the shortest diameter, draw two lines. Outlines and masks show
their area on this slice and their volume in milliliters.

On an X-ray or a mammogram, sizes are those at the detector. The body is closer to the tube, so the
real size is a little smaller. Without a distance between pixels in the file, sizes are in pixels.

## X-rays, mammograms and ultrasound

Single pictures have the same gray values and measures, and all tools for [images](images.md#tools).
Loops, such as ultrasound, play like a [video](video.md), with its timeline and its keys.

## On a phone

Move one finger up and down to go through the slices. Two fingers zoom when they move apart, and
change the gray values when they move together. The name of the gray values at the bottom opens the
others. To correct a mask, choose the brush. The bar at the right still goes through the slices.

## Keys

| Keys | What they do |
|---|---|
| <kbd>↓</kbd>, <kbd>↑</kbd> or <kbd>→</kbd>, <kbd>←</kbd> | Next slice down, up. Hold to go on |
| <kbd>Shift</kbd>+<kbd>↓</kbd>, <kbd>Shift</kbd>+<kbd>↑</kbd> or <kbd>Page Down</kbd>, <kbd>Page Up</kbd> | 10 slices down, up |
| <kbd>Home</kbd>, <kbd>End</kbd> | The top, the bottom |
| <kbd>.</kbd>, <kbd>,</kbd> | Down, up to the next slice that somebody drew on |
| <kbd>P</kbd>, <kbd>M</kbd>, <kbd>E</kbd> | Outline, brush, eraser |
| <kbd>T</kbd> | Similar values |
| <kbd>U</kbd> | Paint only some values, or all |
| <kbd>L</kbd> | Line, to measure |
| <kbd>W</kbd> | Smart select on this slice |
| <kbd>Enter</kbd> | Start the next label |
| <kbd>A</kbd> | Follow it through the slices. Again to stop |
| <kbd>Y</kbd> | Copy it from the nearest slice |
| <kbd>X</kbd> | Take it out of this slice |
| <kbd>D</kbd> | Forget what was drawn here, so that it is filled in again |
| <kbd>Shift</kbd>+<kbd>Home</kbd>, <kbd>Shift</kbd>+<kbd>End</kbd> | Nothing above, below this slice |
| <kbd>Alt</kbd>+<kbd>←</kbd> | Move it by a pixel, with <kbd>Shift</kbd> by ten. The other arrow keys work too |
| <kbd>Shift</kbd>+<kbd>1</kbd> to <kbd>9</kbd> | Gray values by name. With groups of classes these open a group |
| <kbd>Shift</kbd>+<kbd>Y</kbd> | The next gray values that have a name |
| <kbd>Shift</kbd>+<kbd>0</kbd> | Fit the grays to what is in view |
| <kbd>I</kbd> | Swap black and white |
| <kbd>Z</kbd> | Make another plane large, and back |
| <kbd>Ctrl</kbd> and the wheel | Zoom |

The other keys for [images](images.md#tools) work too. In a loop, the keys are those of a
[video](video.md#keys), with <kbd>Shift</kbd>+<kbd>G</kbd> for similar values.
