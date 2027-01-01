"""Finding things without any set-up: in pictures, in videos and in recordings over time.

    names.py      Which of the things it knows belong to the classes of a project.
    detector.py   What is where in one picture. Made by D-FINE small, which knows the 365 kinds of
                  things of Objects365, in 11 MB and without a graphics card.
    tracks.py     From boxes in many frames to tracks with few keyframes.
    following.py  What a connected model finds in single frames, followed in the same way.
    finder.py     All of it: a picture, a video, the job behind the button in the editor, and the
                  model that is listed wherever models are.
    beats.py      Where the heartbeats are in an ECG, and which are unlike the others.
    heart.py      The same as finder.py for them.
    built_in.py   Which models are always there.

In videos: of 100 objects in eight videos that nothing was tuned on, 29 were followed well, 8 came
in pieces and 27 in part. 35 had to be drawn, and 27 suggestions removed. So it saves work and does
not replace people. It is weak at things smaller than 6% of the height, crowds and dancers.
"""
