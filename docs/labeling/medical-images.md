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
- **The value under the pointer** is at the bottom right, in Hounsfield units for CT. For a PET whose
  file says the weight of the patient and the dose, it is the SUV by body weight, beside the Bq/ml.
- **Three planes:** the two others are beside the slice, with lines where you are. Click in one to go
  there. <kbd>Z</kbd> makes another one large and leads back to the slices, and so does taking a tool.
  You draw in the slices of the file, and labels show in all three. **Other planes**, in the settings
  at the bottom right, hides them.
- **As solid things:** below the planes is what is marked, seen from the front. Drag to turn it. A
  slice that was forgotten or went wrong shows as a step.

## Several scans of a patient

The sequences of an MR, or the PET and the CT of one visit, open beside each other. Up to four are in
view, all in the slices of the one that is labeled. So a sagittal T2 is shown axially when the T1 is
axial. Scrolling, zooming and the mark of the pointer go along in all of them, and the values under
the pointer are read from each.

![A brain with a tumor in four MR series beside each other. The outlines of the tumor and of the edema are drawn in all four at the same place.](../images/label-series.webp)

The scans in this picture are from [UPENN-GBM](https://www.cancerimagingarchive.net/collection/upenn-gbm/) of The Cancer
Imaging Archive, under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

- **Draw in any of them.** The label belongs to the labeled scan and shows in all. Similar values and
  painting only some values use the grays of the scan that the pointer is on.
- **Gray values** are set for each scan by itself, and stay for the next patient.
- <kbd>G</kbd> goes through the three ways to look: beside each other, one laid over the other, and one
  alone. <kbd>Z</kbd> makes the scan under the pointer large, and again leads back.
  <kbd>Alt</kbd>+<kbd>1</kbd> to <kbd>4</kbd> show one of them alone.
- **Laid over each other**, a PET is in colors over the CT. The slider says how much of it is seen.
- When there are more than four, the name of a scan is a menu that puts another one in its place.

Which scan is labeled is chosen when a project is made, under **Which scan of each patient is
labeled?** The others are no tasks of their own.

**When the files do not say where the scans lie to each other**, as for some MR of different devices,
each scrolls by itself at first. Scroll both to the same place, move one with <kbd>Space</kbd> held if
it lies beside it, and press <kbd>J</kbd>. From then on they go together, for everybody who opens the
item and in exports. <kbd>J</kbd> again loosens the one under the pointer. Scans are moved, not
turned or bent.

Work can begin once the labeled scan is there. The others load after it. Three more scans are kept
in full up to 512 x 512 x 300, and finer ones a little coarser, which the labels never are.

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

The bar below the scan says beside the size when a slice was filled in or followed, and exports in OpenAnnotate JSON Lines say
`computed` for the others.

**Gray values help to paint.** Press <kbd>U</kbd> with the brush, and it leaves out what is darker or
brighter than what you chose. **Similar values**, <kbd>T</kbd>, takes everything of one gray that
hangs together around a click. Pull from the middle of the thing to its edge to keep it from
running into its neighbor.

## Correct what a model outlined

A [model](../models.md#organs-before-anybody-opens-the-scan) can outline organs before you open the
scan. Its outlines are dashed, and the slices that it made are hollow in the bar beside the picture.
Go through them, and choose the brush or the eraser where one is wrong: your correction changes this
slice and leaves the others. <kbd>Enter</kbd> says that an organ is right and leads to the next one,
and **All are right** says it of all.

Exports say which slices a model made: `computed` is `model` in OpenAnnotate JSON Lines. In DICOM SEG
an organ is `AUTOMATIC` when nobody touched it, `SEMIAUTOMATIC` when somebody took or corrected it,
and `MANUAL` when people drew every slice.

## Outline a lesion with a few clicks

Somebody has to connect a [model for it](../models.md#a-lesion-from-a-few-clicks) once. Then:

1. Choose the class, press <kbd>W</kbd> and click into the lesion. Its outline appears on all slices.
2. Go through the slices. Click on what is missing. Right-click, or hold <kbd>Alt</kbd>, on what does
   not belong to it. This works in the other two planes as well.
3. Press <kbd>Enter</kbd> to keep it, or <kbd>Esc</kbd> to give it up. <kbd>Backspace</kbd> takes back
   the last click.

Where a click is not enough, drag a box around the lesion, or hold <kbd>Shift</kbd> and draw along it
or around it. On a phone, tap, and choose at the bottom whether taps add or take away. When several
scans of a patient are open, you can click in any of them, and the model looks at the labeled one.

## Measure

Use a class for lines. Press <kbd>L</kbd> and pull from one end to the other: the length is in
millimeters. The volume of each organ stands beside its class. Select one and click its volume in the
bar for its area on this slice, the slices it is on, and in a PET the mean and the highest SUV.

**The two diameters of a lesion** have their own template, **Diameters of lesions**. Take
<kbd>K</kbd> and click both ends of the longest diameter, then both ends of the one across it. The
length stands at the pointer while you draw.

Of a patient with several visits, the number of days since the first scan is below the number of the
slice. It is also a filter of the dataset.

For a study, [export the measurements](../data.md#measurements-for-a-study) as a table, with how far
readers agree.

On an X-ray or a mammogram, sizes are those at the detector. The body is closer to the tube, so the
real size is a little smaller. Without a distance between pixels in the file, sizes are in pixels.

## X-rays, mammograms and ultrasound

Single pictures have the same gray values and measures, and all tools for [images](images.md#tools).
Loops, such as ultrasound, play like a [video](video.md), with its timeline and its keys.

## On a phone

Move one finger up and down to go through the slices. Two fingers zoom when they move apart, and
change the gray values when they move together. The name of the gray values at the bottom opens the
others. To correct a mask, choose the brush. The bar at the right still goes through the slices.

Of several scans of a patient one is shown at a time. Swipe to the side for the next one, at the same
slice.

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
| <kbd>W</kbd> | Smart select: on all slices with a [model for it](../models.md#a-lesion-from-a-few-clicks), otherwise on this one |
| <kbd>Enter</kbd> | Start the next label |
| <kbd>A</kbd> | Follow it through the slices. Again to stop |
| <kbd>Y</kbd> | Copy it from the nearest slice |
| <kbd>X</kbd> | It is not on this slice |
| <kbd>D</kbd> | Forget what was drawn here, so that it is filled in again |
| <kbd>Shift</kbd>+<kbd>Home</kbd>, <kbd>Shift</kbd>+<kbd>End</kbd> | Nothing above, below this slice |
| <kbd>Alt</kbd>+<kbd>←</kbd> | Move it by a pixel, with <kbd>Shift</kbd> by ten. The other arrow keys work too |
| <kbd>Shift</kbd>+<kbd>1</kbd> to <kbd>9</kbd> | Gray values by name. With groups of classes these open a group |
| <kbd>Shift</kbd>+<kbd>Y</kbd> | The next gray values that have a name |
| <kbd>Shift</kbd>+<kbd>0</kbd> | Fit the grays to what is in view |
| <kbd>I</kbd> | Invert the grays |
| <kbd>Z</kbd> | Make another plane, or the scan under the pointer, large, and back |
| <kbd>G</kbd> | Several scans: beside each other, over each other, one alone |
| <kbd>Alt</kbd>+<kbd>1</kbd> to <kbd>9</kbd> | Show one of the scans alone |
| <kbd>J</kbd> | Say that two scans are at the same place, or loosen one again |
| <kbd>K</kbd> | Diameters |
| <kbd>Ctrl</kbd> and the wheel | Zoom |

The other keys for [images](images.md#tools) work too. In a loop, the keys are those of a
[video](video.md#keys), with <kbd>Shift</kbd>+<kbd>G</kbd> for similar values.
