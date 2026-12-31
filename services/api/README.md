# OpenAnnotate

Label images, video, medical scans, time series, text, chats, audio, documents and point clouds,
alone or with a team. Open source (Apache-2.0), on your own machine, with every feature included.

```console
pip install openannotate-server
openannotate-server
```

Your browser opens http://localhost:8080 and asks for a name and a password. There is no database
to set up: it brings its own, and keeps everything in the folder `openannotate` in your home.
Without installing anything, `uvx openannotate-server` does the same.

It needs Python 3.12 or newer on Linux or a Mac. Video and sound also need
[ffmpeg](https://ffmpeg.org).

- [Getting started](https://github.com/DJuboor/open-annotate/blob/main/docs/getting-started.md)
- [Other ways to run it](https://github.com/DJuboor/open-annotate/blob/main/infrastructure/README.md),
  for a team or without internet
- [Python SDK](https://pypi.org/project/openannotate-sdk/), to add data and get labels from scripts
