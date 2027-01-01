# Label video

You label an object once, it is followed, and you correct it where needed. What you draw or correct
is a *keyframe*. Between two keyframes the position is calculated.

![A street crossing in the video editor. One person is selected, and the timeline below has a row with keyframes for every person and vehicle.](../images/label-video.webp)

**Begin with Find and follow everything** (<kbd>Shift</kbd>+<kbd>G</kbd>). It makes tracks of the
everyday things that your classes name. <kbd>Enter</kbd> says that a track is right,
<kbd>Backspace</kbd> removes it, and both go to the next. See [what it is good
at](../models.md#find-everything-with-the-built-in-finder). What it missed you label yourself:

1. Press a digit and draw the object in the first frame where you see it.
2. Draw the next one. The first is followed meanwhile.
3. Press <kbd>Space</kbd> to play, and stop where a label is off. Drag it to where the object is. It
   is followed again from there.

## What you draw is followed

Whatever you draw stays on its object in the frames that come, until the object is gone for good, the
video cuts to something else, or a later keyframe of yours begins. Several objects are followed at
once. You can go on working, and the line over the timeline says how many are followed and stops it.

- **A correction counts from its frame on.** What was followed before it stays, what comes after is
  followed again, up to your next keyframe. Your own keyframes never change.
- **Something covers the object:** the label hides, and comes back with the object. If the object
  comes back somewhere else, it is not found again: go there, show it with <kbd>X</kbd> and put it
  in place.
- **<kbd>Ctrl</kbd>+<kbd>Z</kbd>** takes back what you drew or corrected, with everything that was
  followed because of it.
- **In the timeline** diamonds are your keyframes, and a lighter stretch with small marks was
  followed. <kbd>↓</kbd> and <kbd>↑</kbd> go to your keyframes.
- **Submit** waits until the following is done, and says so. **Submit now** stops it and submits what
  there is. If you change something meanwhile, nothing is submitted.

Turn **Follow what I draw** off over the timeline, in the menu on a phone, or with
<kbd>Shift</kbd>+<kbd>T</kbd>, and labels stand still until you move them. <kbd>A</kbd> then follows
what is selected from this frame on, and <kbd>Shift</kbd>+<kbd>A</kbd> back to where it came into
view. Without a selection they follow everything in view that stands still or ends here.

It is right about objects that stay in view and look different from what is around them. Look closer
at small things, at many alike that pass each other, and at fast turns. Outlines and brushed areas
are made anew in every frame, which takes longer and [needs a graphics
card](../models.md#follow-in-videos). Lines and keypoints move and grow with the object and keep their
form.

To do it yourself, press <kbd>Shift</kbd>+<kbd>→</kbd> a few times and drag the label, press
<kbd>X</kbd> where something hides the object and again where it comes back, and <kbd>W</kbd> where it
leaves the picture.

## More ways to label

**Many alike:** mark one and press <kbd>Shift</kbd>+<kbd>J</kbd> to [find the
rest](images.md#mark-one-get-the-others) in this frame. <kbd>Enter</kbd> keeps them, and
<kbd>A</kbd> keeps them and follows all of them. Several tracks made this way are suggestions, so
look through them.

**Moments** mark a stretch of time, such as "door is open". Choose a class for moments first, then
press <kbd>I</kbd> where it starts and <kbd>O</kbd> where it ends. <kbd>Shift</kbd>+<kbd>X</kbd>
marks a single frame, such as a cut.

**Look twice.** <kbd>Shift</kbd>+<kbd>Space</kbd> repeats a second and a half before and after this
frame, and the editor stays at the frame. When a project only asks questions about its videos, clips
of up to a minute play by themselves and repeat.

## Correct what a tracker made

Trackers often set a keyframe in every frame, so moving a box changes only that one frame.

1. Move the box to where it belongs and press <kbd>Z</kbd>. The frames up to a second before and
   after move too, less the further away they are.
2. Press <kbd>Shift</kbd>+<kbd>D</kbd> to remove the keyframes that the others make unnecessary. It
   says how many are left.

Whoever imports the tracks can have most of these keyframes left out, see
[Data](../data.md#import-labels).

## Keys

| Keys | What they do |
|---|---|
| <kbd>Space</kbd> | Play or pause |
| <kbd>Shift</kbd>+<kbd>Space</kbd> | Repeat what happens around this frame |
| <kbd>→</kbd>, <kbd>←</kbd> | Next, previous frame. Hold to go on |
| <kbd>Shift</kbd>+<kbd>→</kbd>, <kbd>Shift</kbd>+<kbd>←</kbd> | 10 frames further, back |
| <kbd>.</kbd>, <kbd>,</kbd> | A second further, back |
| <kbd>↓</kbd>, <kbd>↑</kbd> | Next, previous keyframe of yours, or where the object hides or comes back |
| <kbd>L</kbd>, <kbd>J</kbd> | Play, play backwards. Press again for faster |
| <kbd>K</kbd> | Pause |
| <kbd>Home</kbd>, <kbd>End</kbd> | First, last frame |
| <kbd>G</kbd> | Go to a frame |
| <kbd>X</kbd> | Hide the object from here, or show it again |
| <kbd>W</kbd>, <kbd>Shift</kbd>+<kbd>W</kbd> | End the track here, continue it to the end |
| <kbd>Y</kbd> | Copy the last keyframe here |
| <kbd>D</kbd> | Delete this keyframe |
| <kbd>Z</kbd> | Move the frames around it too |
| <kbd>Shift</kbd>+<kbd>D</kbd> | Clear the keyframes that nobody needs |
| <kbd>T</kbd>, <kbd>U</kbd> | Split the track here, join selected tracks into one |
| <kbd>Shift</kbd>+<kbd>G</kbd> | Find and follow everything |
| <kbd>A</kbd>, <kbd>Shift</kbd>+<kbd>A</kbd> | Follow the selected objects from here on, back from here. Without a selection, everything in view that stands still or ends here |
| <kbd>Shift</kbd>+<kbd>T</kbd> | Follow what you draw, or not |
| <kbd>Shift</kbd>+<kbd>J</kbd> | Find everything in this frame that is like the selected label |
| <kbd>I</kbd>, <kbd>O</kbd> | A moment starts here, ends here |
| <kbd>Shift</kbd>+<kbd>X</kbd> | Mark only this frame |
| <kbd>Shift</kbd>+<kbd>L</kbd>, <kbd>Shift</kbd>+<kbd>K</kbd> | Line, keypoints |
| <kbd>O</kbd> or <kbd>Shift</kbd>+<kbd>O</kbd> | Hide or show all labels. In a project with moments only <kbd>Shift</kbd>+<kbd>O</kbd> |
| <kbd>Alt</kbd>+<kbd>←</kbd>, <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>←</kbd> | Move the label by one pixel, by ten. The other arrow keys work too |
| <kbd>Delete</kbd> or <kbd>Backspace</kbd> | Delete the label in all frames, or take back the last point |

The tools for [images](images.md#tools) work too, except smart select, and so do the keys for
selecting, copying and zooming.
