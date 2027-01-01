# /// script
# requires-python = ">=3.12"
# dependencies = [
#   "huggingface-hub==2.9.0",
#   "numpy==2.6.0",
#   "onnx==1.24.0",
#   "onnxruntime==1.32.0",
#   "onnxscript==0.7.2",
#   "onnxslim==0.1.101",
#   "torch==2.16.0",
# ]
# ///
"""Makes the two files that follow objects in the browser, and compares them with the network.

Usage: uv run make.py FOLDER
"""

import hashlib
import pickle
import sys
import zipfile
from pathlib import Path
from typing import IO, Any

import numpy as np
import onnx
import onnxruntime
import onnxslim
import torch
from huggingface_hub import HfFileSystem
from network import Search, Template, load
from onnxruntime.quantization.matmul_nbits_quantizer import (
    DefaultWeightOnlyQuantConfig,
    MatMulNBitsQuantizer,
)
from onnxruntime.transformers.float16 import convert_float_to_float16
from torch import Tensor

REVISION = "a3fd3ff67b8974fff725fb3ac2c40751db215860"
CHECKPOINT = f"kangben258/UETrack@{REVISION}/uetrack/checkpoints/uetrack_small.tar"
TYPES = {"FloatStorage": torch.float32, "HalfStorage": torch.float16, "LongStorage": torch.int64}
START_OF_TEXT = "text_encoder.clip.token_embedding.weight"  # only its first row is needed


class _Ignored:
    """Stands for everything in the file that is no tensor."""

    def __init__(self, *_: Any, **__: Any) -> None: ...
    def __setstate__(self, _: Any) -> None: ...
    def __setitem__(self, *_: Any) -> None: ...
    def append(self, _: Any) -> None: ...
    def extend(self, _: Any) -> None: ...


class _Names(pickle.Unpickler):
    """Reads the list of tensors. Runs nothing of what the file names."""

    def find_class(self, module: str, name: str) -> Any:
        if name in TYPES:
            return TYPES[name]
        if name == "_rebuild_tensor_v2":
            return lambda *about: about
        if name == "_rebuild_parameter":
            return lambda tensor, *_: tensor
        return type(name, (dict,), {}) if name == "OrderedDict" else type(name, (_Ignored,), {})

    def persistent_load(self, pid: tuple[Any, ...]) -> tuple[Any, ...]:
        return pid[1:]


def weights_in(file: IO[bytes]) -> dict[str, Tensor]:
    """Read the weights of the network out of the checkpoint, and not those for training on."""
    with zipfile.ZipFile(file) as archive:
        index = next(name for name in archive.namelist() if name.endswith("data.pkl"))
        found: dict[str, Tensor] = {}
        with archive.open(index) as listing:
            tensors = _Names(listing).load()["net"]
        for name, ((kind, key, *_), offset, size, stride, *_) in tensors.items():
            with archive.open(f"{index.removesuffix('data.pkl')}data/{key}") as data:
                if name == START_OF_TEXT:
                    row = bytearray(data.read(size[1] * kind.itemsize))
                    found[name] = torch.frombuffer(row, dtype=kind)
                elif name.startswith(("encoder.", "decoder.", "text_encoder.", "interface")):
                    flat = torch.frombuffer(bytearray(data.read()), dtype=kind)
                    found[name] = torch.as_strided(flat, size, stride, offset).clone()
    return found


def written(module: Template | Search, inputs: dict[str, Tensor], outputs: list[str]) -> Any:
    """Export a part of the network, for any number of objects at once."""
    several = torch.export.Dim("objects", min=1, max=64)
    made = torch.onnx.export(
        module,
        tuple(inputs.values()),
        input_names=list(inputs),
        output_names=outputs,
        dynamic_shapes=tuple({0: several} for _ in inputs),
        opset_version=20,
        verbose=False,
    )
    return onnxslim.slim(made.model_proto)


def smaller(model: Any) -> Any:
    """Store large matrices with 8 bits."""
    config = DefaultWeightOnlyQuantConfig(
        block_size=32, is_symmetric=True, accuracy_level=4, bits=8
    )
    quantizer = MatMulNBitsQuantizer(model, algo_config=config)
    quantizer.process()
    return quantizer.model.model


def main(folder: Path) -> None:
    """Download the weights, and write both files."""
    torch.set_grad_enabled(False)
    with HfFileSystem().open(CHECKPOINT, block_size=1 << 20) as file:
        template, search = load(weights_in(file))
    drawn = {"pixels": torch.randn(2, 3, 112, 112), "covered": torch.rand(2, 49, 1)}
    around = {"pixels": torch.randn(2, 3, 224, 224), "look_for": template(*drawn.values())}
    template_file = written(template, drawn, ["look_for"])
    search_file = smaller(written(search, around, ["score", "boxes"]))
    for name, model, inputs, truth in (
        ("uetrack_small_template_fp16.onnx", template_file, drawn, [around["look_for"]]),
        ("uetrack_small_search_q8f16.onnx", search_file, around, search(*around.values())),
    ):
        path = folder / name
        onnx.save(convert_float_to_float16(model, keep_io_types=True), path)
        said = onnxruntime.InferenceSession(path).run(
            None, {k: v.numpy() for k, v in inputs.items()}
        )
        apart = max(np.abs(a - b.numpy()).max() for a, b in zip(said, truth, strict=True))
        sha256 = hashlib.sha256(path.read_bytes()).hexdigest()
        print(f"{name}: {path.stat().st_size} bytes, sha256 {sha256}, off by {apart:.4f} at most")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
