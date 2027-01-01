"""Falcon Perception, a network that reads a picture and a sentence, and says where that is.

Its weights are by the Technology Innovation Institute (TII), Abu Dhabi, under Apache-2.0:
https://github.com/tiiuae/Falcon-Perception. The network is written anew here for running only,
after their version for MLX, from which the formulas and the names of the parameters are taken. See
falcon.NOTICE. What draws their outlines is left out, because SAM draws better ones from the boxes.

The network is one row of layers for everything. The parts of a picture see each other and nothing
of the text, so a picture is read once (read), and any number of sentences are asked about it
together (Questions). About each sentence it says whether the thing is there, and then one object
after the other: a word for its middle, one for its size, and one that stands for its outline.

With weights in half precision, what goes from layer to layer stays in full precision: some numbers
in it are too large for 16 bits.
"""

from dataclasses import dataclass
from math import log2, pi
from typing import Any

import torch
from torch import Tensor, nn
from torch.nn import functional

_ROOM = 96  # words by which the memory of a question grows, so that its size seldom changes
_SAME_PLACE = 0.01  # middles that are nearer to each other than this are one object
_TRIES = 10  # to find another place for an object that was named before


@dataclass(frozen=True)
class Shape:
    """The sizes of the network."""

    width: int
    layers: int
    heads: int
    shared: int  # keys and values, each of which serves several heads
    head: int
    inner: int
    words: int
    patch: int
    waves: int
    bins_inner: int
    bins: int

    @classmethod
    def of(cls, config: dict[str, Any]) -> "Shape":
        """Return the sizes that the config.json beside the weights says."""
        return cls(
            width=config["dim"],
            layers=config["n_layers"],
            heads=config["n_heads"],
            shared=config["n_kv_heads"],
            head=config["head_dim"],
            inner=config["ffn_dim"],
            words=config["vocab_size"],
            patch=config["spatial_patch_size"],
            waves=config["coord_enc_dim"] // 2,
            bins_inner=config["coord_dec_dim"],
            bins=config["coord_out_dim"],
        )


@dataclass(frozen=True)
class Words:
    """The words with a meaning of their own, by their number."""

    begin_image: int = 244
    registers: tuple[int, ...] = (245, 246, 247, 248)
    end_image: int = 230
    there: int = 268
    not_there: int = 269
    middle: int = 240
    size: int = 241
    outline: int = 262


@dataclass
class Picture:
    """A picture that was read: what each layer remembers of its parts, as keys and values."""

    keys: list[Tensor]  # for each layer: heads, parts, size of a head
    values: list[Tensor]


def _norm(x: Tensor, dtype: torch.dtype) -> Tensor:
    return functional.rms_norm(x.float(), (x.shape[-1],), eps=1e-5).to(dtype)


def _turned(x: Tensor, turn: tuple[Tensor, Tensor]) -> Tensor:
    """Turn each pair of numbers by its angle, which is how the network knows places."""
    cos, sin = turn
    a, b = x[..., 0::2], x[..., 1::2]
    return torch.stack((a * cos - b * sin, a * sin + b * cos), -1).flatten(-2)


class _Attention(nn.Module):
    """Looks at what came before. A head that finds nothing of use looks at its sink instead."""

    def __init__(self, shape: Shape) -> None:
        super().__init__()
        self._shape = shape
        mine, shared = shape.heads * shape.head, shape.shared * shape.head
        self._sizes = [mine, shared, shared]
        self.wqkv = nn.Linear(shape.width, sum(self._sizes), bias=False)
        self.wo = nn.Linear(mine, shape.width, bias=False)
        self.sinks = nn.Parameter(torch.empty(shape.heads))

    def parts(self, x: Tensor, turn: tuple[Tensor, Tensor]) -> tuple[Tensor, Tensor, Tensor]:
        """Return queries, keys and values: batch, heads, words, size of a head."""
        each = self._shape.heads // self._shape.shared
        dtype = self.wo.weight.dtype
        query, key, value = (
            part.unflatten(-1, (-1, self._shape.head)).transpose(1, 2)
            for part in self.wqkv(_norm(x, dtype)).split(self._sizes, -1)
        )
        key = _norm(key, dtype).repeat_interleave(each, 1)
        value = value.repeat_interleave(each, 1)
        return _turned(_norm(query, dtype), turn), _turned(key, turn), value

    def among(self, query: Tensor, key: Tensor, value: Tensor) -> Tensor:
        """Let all words see all others. The sink is one more of them, with nothing to say."""
        batch, heads, words, size = key.shape
        nothing = key.new_zeros(batch, heads, 1, size)
        pull = key.new_zeros(1, heads, 1, words + 1)
        pull[..., -1] = self.sinks[:, None]
        key, value = torch.cat([key, nothing], 2), torch.cat([value, nothing], 2)
        pull = pull.expand(batch, heads, words, words + 1)
        return self._joined(functional.scaled_dot_product_attention(query, key, value, pull))

    def about(
        self, query: Tensor, picture: tuple[Tensor, Tensor], own: tuple[Tensor, Tensor], see: Tensor
    ) -> Tensor:
        """Let the words of several questions see one picture, and each question its own words.

        For the picture, the words of all questions are one long row, so nothing of it is copied.
        """
        batch, _, words, size = query.shape
        scale = size**-0.5
        row = query.transpose(0, 1).flatten(1, 2)
        far = (row * scale) @ picture[0].mT
        near = ((query * scale) @ own[0].mT).masked_fill(~see, float("-inf"))
        near = near.transpose(0, 1).flatten(1, 2)
        sink = self.sinks[:, None, None].expand(-1, batch * words, 1)
        weight = torch.cat([far, near, sink], 2).softmax(2)
        far, near, _ = weight.split([far.shape[2], near.shape[2], 1], 2)
        said = (far @ picture[1]).unflatten(1, (batch, words)).transpose(0, 1)
        return self._joined(said + near.unflatten(1, (batch, words)).transpose(0, 1) @ own[1])

    def _joined(self, x: Tensor) -> Tensor:
        return self.wo(x.transpose(1, 2).flatten(2))


class _Forward(nn.Module):
    """The part of a layer that looks at each word by itself. Gates and values alternate."""

    def __init__(self, shape: Shape) -> None:
        super().__init__()
        self.w13 = nn.Linear(shape.width, 2 * shape.inner, bias=False)
        self.w2 = nn.Linear(shape.inner, shape.width, bias=False)

    def forward(self, x: Tensor) -> Tensor:
        both = self.w13(_norm(x, self.w2.weight.dtype))
        gate = both[..., 0::2].relu() / 16  # the square would not fit into half precision
        return self.w2(gate.square() * both[..., 1::2]).float() * 256


class _Layer(nn.Module):
    def __init__(self, shape: Shape) -> None:
        super().__init__()
        self.attention = _Attention(shape)
        self.feed_forward = _Forward(shape)


class _LastNorm(nn.Module):
    def __init__(self, shape: Shape) -> None:
        super().__init__()
        self.weight = nn.Parameter(torch.empty(shape.width))

    def forward(self, x: Tensor) -> Tensor:
        return _norm(x, self.weight.dtype) * self.weight


class _Encoder(nn.Module):
    """Turns two numbers from 0 to 1 into a word."""

    def __init__(self, shape: Shape) -> None:
        super().__init__()
        self.embed = nn.Linear(2, shape.waves, bias=False)
        self.transform = nn.Linear(2 * shape.waves, shape.width, bias=False)

    def forward(self, x: Tensor) -> Tensor:
        angle = 2 * pi * self.embed(x)
        return self.transform(torch.cat([angle.cos(), angle.sin()], -1))


class _Decoder(nn.Module):
    """Reads two numbers out of a word, as how likely each step of a scale is."""

    def __init__(self, shape: Shape) -> None:
        super().__init__()
        self.w1 = nn.Linear(shape.width, shape.bins_inner, bias=False)
        self.w2 = nn.Linear(shape.bins_inner, shape.bins, bias=False)

    def forward(self, x: Tensor) -> Tensor:
        return self.w2(self.w1(x).relu().square()).unflatten(-1, (2, -1))


class Falcon(nn.Module):
    """The network. Its parameters have the names of the file with the weights."""

    def __init__(self, shape: Shape) -> None:
        super().__init__()
        self.shape, self.words = shape, Words()
        self.tok_embeddings = nn.Embedding(shape.words, shape.width)
        self.img_projector = nn.Linear(3 * shape.patch**2, shape.width, bias=False)
        self.layers = nn.ModuleList(_Layer(shape) for _ in range(shape.layers))
        self.norm = _LastNorm(shape)
        self.output = nn.Linear(shape.width, shape.words, bias=False)
        self.coord_encoder, self.coord_decoder = _Encoder(shape), _Decoder(shape)
        self.size_encoder, self.size_decoder = _Encoder(shape), _Decoder(shape)
        # How much each pair of numbers is turned for a step down and a step across.
        self.register_buffer("freqs_cis_golden", torch.empty(shape.heads, shape.head // 4, 2))

    def read(self, pixels: Tensor) -> Picture:
        """Read a picture. pixels are from -1 to 1: height, width, 3, and sides divide by 16."""
        patch, words = self.shape.patch, self.words
        rows, columns = pixels.shape[0] // patch, pixels.shape[1] // patch
        parts = pixels.unflatten(1, (columns, patch)).unflatten(0, (rows, patch)).transpose(1, 2)
        first = torch.tensor([words.begin_image, *words.registers], device=pixels.device)
        weight = self.img_projector.weight
        seen = self.img_projector(parts.reshape(rows * columns, -1).to(weight.dtype))
        x = torch.cat([self.tok_embeddings(first), seen])[None].float()
        # The longer side reaches further than 1, so that a step is as long in both directions.
        down, across = (rows / columns) ** 0.5, (columns / rows) ** 0.5
        place = torch.cartesian_prod(
            torch.linspace(-down, down, rows), torch.linspace(-across, across, columns)
        )
        place = functional.pad(place, (0, 0, len(first), 0)).to(pixels.device)
        turn = self._turn(torch.zeros(1, len(place), device=pixels.device), place)
        picture = Picture([], [])
        for layer in self.layers:
            query, key, value = layer.attention.parts(x, turn)
            picture.keys.append(key[0])
            picture.values.append(value[0])
            x = x + layer.attention.among(query, key, value)
            x = x + layer.feed_forward(x)
        return picture

    def _turn(self, count: Tensor, place: Tensor | None = None) -> tuple[Tensor, Tensor]:
        """Return the angles for words by their number in the text, and their place in a picture.

        The first half of each head has the number, and the second half the place.
        """
        pairs = self.shape.head // 4
        slower = 10000.0 ** (-torch.arange(pairs, device=count.device) / pairs)
        by_number = (count[..., None] * slower)[:, None].expand(-1, self.shape.heads, -1, -1)
        by_place = torch.zeros_like(by_number)
        if place is not None:
            by_place = torch.einsum("sp,hfp->hsf", place, self.freqs_cis_golden.float())[None]
        angle = torch.cat([by_number, by_place], -1)
        dtype = self.output.weight.dtype
        return angle.cos().to(dtype), angle.sin().to(dtype)


class Questions:
    """Sentences that are asked about one picture, and the objects that were found so far.

    there is how sure the network is of each that there is such a thing. After begin, each next
    finds one more object for every sentence that is not finished.
    """

    def __init__(self, model: Falcon, picture: Picture, asked: list[list[int]]) -> None:
        """Take the words of each sentence, in the form that the network was trained with."""
        self._model, self._picture = model, picture
        self._device = model.output.weight.device
        self._longest = max(map(len, asked))
        self._texts = asked
        self._empty = torch.tensor([self._longest - len(a) for a in asked], device=self._device)
        self._at = 0  # words so far
        self._keys: list[Tensor] = []
        self._values: list[Tensor] = []
        self._last = torch.empty(0)  # what the network made of the last word
        self.there: list[float] = [0.0] * len(asked)
        self._going: list[int] = []
        self._middles = torch.zeros(len(asked), 0, 2, device=self._device)
        self.boxes: list[list[tuple[float, float, float, float]]] = [[] for _ in asked]

    @property
    def is_done(self) -> bool:
        """Return whether every sentence is finished."""
        return not self._going

    def begin(self, least: float) -> None:
        """Find out which things are there. Only those of which it is surer than least go on."""
        words = self._model.words
        tokens = [[0] * (self._longest - len(a)) + a for a in self._texts]
        self._at = 0
        last = self._go_on(self._model.tok_embeddings(torch.tensor(tokens, device=self._device)))
        sure = self._model.output(last).float().softmax(-1)[:, [words.there, words.not_there]]
        self.there = sure[:, 0].tolist()
        there = torch.full((len(tokens), 1), words.there, device=self._device)
        self._last = self._go_on(self._model.tok_embeddings(there))
        self._going = [i for i, one in enumerate(self.there) if one >= least]
        self._stop_those_that_end()

    def next(self) -> None:
        """Find the next object of each sentence. Done twice from the same state, it is the same."""
        model, words, at = self._model, self._model.words, self._at
        middle = self._other_places(model.coord_decoder(self._last).float())
        dtype = model.output.weight.dtype
        last = self._go_on(model.coord_encoder(middle.to(dtype))[:, None])
        steps = model.size_decoder(last).float()
        smallest = log2(1 / steps.shape[-1])
        size = 2 ** (smallest - steps.argmax(-1) / (steps.shape[-1] - 1) * smallest)
        outline = torch.full((len(size), 1), words.outline, device=self._device)
        after = [model.size_encoder(size.to(dtype))[:, None], model.tok_embeddings(outline)]
        try:
            last = self._go_on(torch.cat(after, 1))
        except RuntimeError:  # out of memory: whoever asked tries this object again
            self._at = at
            raise
        self._last = last
        self._middles = torch.cat([self._middles, middle[:, None]], 1)
        found = torch.cat([middle, size], 1).tolist()
        for i in self._going:
            x, y, h, w = found[i]
            self.boxes[i].append((x - w / 2, y - h / 2, w, h))
        self._stop_those_that_end()

    def _stop_those_that_end(self) -> None:
        said = self._model.output(self._last).argmax(-1).tolist()
        self._going = [i for i in self._going if said[i] == self._model.words.middle]

    def _other_places(self, steps: Tensor) -> Tensor:
        """Return the likeliest middle of each next object that is not one of those before."""
        count = steps.shape[-1]
        middle = steps.argmax(-1) / count
        if not self._middles.shape[1]:
            return middle
        known = (self._middles - middle[:, None]).abs().amax(-1).amin(1) < _SAME_PLACE
        for i in known.nonzero().flatten().tolist():
            own = steps[i].clone()
            for _ in range(_TRIES):
                best = own.argmax(-1)
                other = best / count
                if (self._middles[i] - other).abs().amax(-1).min() >= _SAME_PLACE:
                    middle[i] = other
                    break
                own[[0, 1], best] = float("-inf")
        return middle

    def _go_on(self, x: Tensor) -> Tensor:
        """Add words to all questions, and return what the network makes of the last one."""
        x = x.float()
        batch, words = x.shape[:2]
        end = self._at + words
        self._make_room(end, batch)
        number = torch.arange(self._at, end, device=self._device) - self._empty[:, None]
        turn = self._model._turn(number.clamp(min=0))
        room = torch.arange(self._keys[0].shape[2], device=self._device)
        see = (room >= self._empty[:, None, None]) & (room <= room[self._at : end, None])
        for n, layer in enumerate(self._model.layers):
            query, key, value = layer.attention.parts(x, turn)
            self._keys[n][:, :, self._at : end] = key
            self._values[n][:, :, self._at : end] = value
            own = self._keys[n], self._values[n]
            picture = self._picture.keys[n], self._picture.values[n]
            x = x + layer.attention.about(query, picture, own, see[:, None])
            x = x + layer.feed_forward(x)
        self._at = end
        return self._model.norm(x[:, -1])

    def _make_room(self, end: int, batch: int) -> None:
        have = self._keys[0].shape[2] if self._keys else 0
        if end <= have:
            return
        more = -(-(end - have) // _ROOM) * _ROOM
        shape = self._model.shape
        empty = self._picture.keys[0].new_zeros(batch, shape.heads, more, shape.head)
        if not have:
            self._keys = [empty.clone() for _ in range(shape.layers)]
            self._values = [empty.clone() for _ in range(shape.layers)]
            return
        self._keys = [torch.cat([old, empty], 2) for old in self._keys]
        self._values = [torch.cat([old, empty], 2) for old in self._values]
