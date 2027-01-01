# The model that follows objects in the browser

`make.py` turns the weights of [UETrack](https://huggingface.co/kangben258/UETrack) (Apache-2.0,
small size) into the two ONNX files that `model_files.json` names as `uetrack`. It reads about
240 MB of the checkpoint, and nothing of the file is executed.

```console
uv run make.py FOLDER
```

It prints the size and checksum of each file, which are those in `model_files.json`, and how far its
answers are from those of the network with full precision. `network.py` is the network, written anew
for running only. Nothing of this is part of the server or of the tests.
