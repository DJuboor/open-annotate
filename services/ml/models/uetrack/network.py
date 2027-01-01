"""UETrack in its small size, written anew for running only. The weights are those of its authors.

It has two parts, so that what does not change from frame to frame is worked out once: how the
object looks where somebody drew it, and where that is in the pixels around the last place.
"""

import math
from itertools import pairwise

import torch
import torch.nn.functional as F  # noqa: N812
from torch import Tensor, nn

DIM, HEADS, EXPERTS = 384, 6, 4
LAYERS = 4  # the last one has experts
CLIP = "text_encoder.clip."


def _norm(dim: int) -> nn.LayerNorm:
    return nn.LayerNorm(dim, eps=1e-6)


class Each(nn.Module):
    """A step of the first stages: every place on its own."""

    def __init__(self, dim: int) -> None:
        super().__init__()
        self.norm2, self.ffn_ln = _norm(dim), _norm(3 * dim)
        self.fc1, self.fc2 = nn.Linear(dim, 3 * dim), nn.Linear(3 * dim, dim)

    def forward(self, x: Tensor) -> Tensor:
        """Return the places, changed a little."""
        return x + self.fc2(self.ffn_ln(F.gelu(self.fc1(self.norm2(x)))))


class Merge(nn.Module):
    """Makes one place of four."""

    def __init__(self, dim: int) -> None:
        super().__init__()
        self.norm, self.reduction = _norm(dim), nn.Conv2d(dim, 2 * dim, 2, 2)

    def forward(self, x: Tensor) -> Tensor:
        """Return a quarter of the places, with twice the numbers each."""
        return self.reduction(self.norm(x).permute(0, 3, 1, 2)).permute(0, 2, 3, 1)


class Block(nn.Module):
    """A layer in which every place looks at all others."""

    def __init__(self, experts: int) -> None:
        super().__init__()
        self.experts = experts
        self.norm1, self.norm2, self.ffn_ln = _norm(DIM), _norm(DIM), _norm(3 * DIM)
        self.q, self.v, self.proj = (nn.Linear(DIM, DIM) for _ in range(3))
        self.k = nn.Linear(DIM, DIM, bias=False)
        self.gamma_1, self.gamma_2 = (nn.Parameter(torch.ones(DIM)) for _ in range(2))
        many = [experts] if experts else []
        self.w1, self.w2 = (nn.Parameter(torch.zeros(*many, DIM, 3 * DIM)) for _ in range(2))
        self.w3 = nn.Parameter(torch.zeros(*many, 3 * DIM, DIM))
        ones = [experts or 1, 1]
        self.b1, self.b2 = (nn.Parameter(torch.zeros(*ones, 3 * DIM)) for _ in range(2))
        self.b3 = nn.Parameter(torch.zeros(*ones, DIM))
        if experts:
            self.slots = nn.Linear(DIM, DIM * experts, bias=False)
            self.slot_gamma = nn.Parameter(torch.ones(DIM))

    def attend(self, x: Tensor) -> Tensor:
        """Let every place look at all others."""
        n, count, _ = x.shape
        q, k, v = (
            part(x).reshape(n, count, HEADS, -1).transpose(1, 2)
            for part in (self.q, self.k, self.v)
        )
        share = ((q * (DIM // HEADS) ** -0.5) @ k.transpose(2, 3)).softmax(-1)
        return self.proj((share @ v).transpose(1, 2).reshape(n, count, DIM))

    def think(self, x: Tensor) -> Tensor:
        """A layer with a gate."""
        gate = F.silu(x @ self.w1 + self.b1) * (x @ self.w2 + self.b2)
        return self.ffn_ln(gate) @ self.w3 + self.b3

    def ask_experts(self, x: Tensor) -> Tensor:
        """Several such layers, each for the places that fit it best."""
        n, count, _ = x.shape
        e = self.experts
        padded = count + (-count) % e
        x = F.pad(x, (0, 0, 0, padded - count))
        slots = padded // e
        share = torch.full((slots, 1), 1.0 / e)
        share[-1] = 1.0 / (e - (padded - count))
        mean = x.reshape(n, slots, e, DIM).sum(2) * share
        names = self.slots(mean).reshape(n, slots, e, DIM).transpose(1, 2)
        length = names.norm(dim=-1, keepdim=True).clamp(min=1e-12)
        names = names / length * math.sqrt(DIM) * self.slot_gamma
        x = x[:, :count]  # what was only added to fill up counts for nothing in either softmax
        fit = x @ names.reshape(n, e * slots, DIM).transpose(1, 2)
        asked = fit.softmax(1).transpose(1, 2) @ x
        # One after the other, because only products with a plain matrix can be stored in few bits.
        gates = [
            F.silu(way @ self.w1[i] + self.b1[i]) * (way @ self.w2[i] + self.b2[i])
            for i, way in enumerate(asked.split(slots, 1))
        ]
        said = [self.ffn_ln(gate) @ self.w3[i] + self.b3[i] for i, gate in enumerate(gates)]
        return fit.softmax(2) @ torch.cat(said, 1)

    def forward(self, x: Tensor) -> Tensor:
        """Return the places after they looked at each other."""
        x = x + self.gamma_1 * self.attend(self.norm1(x))
        y = self.norm2(x)
        return x + self.gamma_2 * (self.ask_experts(y) if self.experts else self.think(y))


class Body(nn.Module):
    """What both parts share."""

    def __init__(self) -> None:
        super().__init__()
        self.patch = nn.Conv2d(3, 96, 4, 4)
        self.early = nn.Sequential(Each(96), Merge(96), Each(192), Merge(192))
        self.blocks = nn.ModuleList(Block(0 if i < LAYERS - 1 else EXPERTS) for i in range(LAYERS))
        self.fc_norm = _norm(DIM)
        for name, size in (("first", 1), ("text", 1), ("place_x", 196), ("place_z", 49)):
            self.register_buffer(name, torch.zeros(1, size, DIM))
        for name in ("outside", "inside"):
            self.register_buffer(name, torch.zeros(DIM))

    def look(self, pixels: Tensor) -> Tensor:
        """Return what is at each place of 16 x 16 pixels."""
        return self.early(self.patch(pixels).permute(0, 2, 3, 1)).flatten(1, 2)


class Template(nn.Module):
    """How an object looks."""

    def __init__(self, body: Body) -> None:
        super().__init__()
        self.body = body

    def forward(self, pixels: Tensor, covered: Tensor) -> Tensor:
        """Take pixels [n, 3, 112, 112] and how much of each of 7 x 7 places the box covers."""
        b = self.body
        return b.look(pixels) + b.place_z + b.inside * covered + b.outside * (1 - covered)


def _head(out: int) -> nn.Sequential:
    sizes = (DIM, 256, 128, 64, 32)
    steps = [step for a, b in pairwise(sizes) for step in (nn.Conv2d(a, b, 3, 1, 1), nn.ReLU())]
    return nn.Sequential(*steps, nn.Conv2d(32, out, 1))


class Search(nn.Module):
    """Where the object is."""

    def __init__(self, body: Body) -> None:
        super().__init__()
        self.body = body
        self.ctr, self.offset, self.size = _head(1), _head(2), _head(2)
        at = torch.arange(14.0)
        grid = torch.stack([at.repeat(14), at.repeat_interleave(14)], 1)
        self.register_buffer("grid", grid[None])

    def forward(self, pixels: Tensor, template: Tensor) -> tuple[Tensor, Tensor]:
        """Return how likely it is at each of 14 x 14 places, and its box there."""
        b = self.body
        x = b.look(pixels) + b.place_x
        n = template.shape[0]
        x = torch.cat([b.first.expand(n, -1, -1), x, template, b.text.expand(n, -1, -1)], 1)
        for block in b.blocks:
            x = block(x)
        x = b.fc_norm(x[:, 1:197]).transpose(1, 2).reshape(n, DIM, 14, 14)
        score, size, offset = self.ctr(x).sigmoid(), self.size(x).sigmoid(), self.offset(x)
        center = (offset.flatten(2).transpose(1, 2) + self.grid) / 14
        return score.flatten(1), torch.cat([center, size.flatten(2).transpose(1, 2)], 2)


def _no_words(w: dict[str, Tensor]) -> Tensor:
    """What the text encoder says about no text. It looks only at the first token then."""
    clip = {k.removeprefix(CLIP): v for k, v in w.items() if k.startswith(CLIP)}
    x = (clip["token_embedding.weight"] + clip["positional_embedding"][0])[None]
    for i in range(12):
        p = f"transformer.resblocks.{i}."
        y = F.layer_norm(x, (768,), clip[p + "ln_1.weight"], clip[p + "ln_1.bias"])
        # One token sees only itself, so what it gets is its own value.
        value = clip[p + "attn.in_proj_weight"][1536:], clip[p + "attn.in_proj_bias"][1536:]
        out = clip[p + "attn.out_proj.weight"], clip[p + "attn.out_proj.bias"]
        x = x + F.linear(F.linear(y, *value), *out)
        y = F.layer_norm(x, (768,), clip[p + "ln_2.weight"], clip[p + "ln_2.bias"])
        y = F.linear(y, clip[p + "mlp.c_fc.weight"], clip[p + "mlp.c_fc.bias"])
        y = y * torch.sigmoid(1.702 * y)
        x = x + F.linear(y, clip[p + "mlp.c_proj.weight"], clip[p + "mlp.c_proj.bias"])
    x = F.layer_norm(x, (768,), clip["ln_final.weight"], clip["ln_final.bias"])
    x = x @ clip["text_projection"]
    return F.linear(x, w["interface_text_proj.weight"], w["interface_text_proj.bias"])


def _early(w: dict[str, Tensor]) -> dict[str, Tensor]:
    """The first stages, in which the authors store every matrix as a picture of one pixel."""
    both = w["patch_embed.proj.weight"]
    # There is no second kind of camera, so each picture would go in twice.
    new = {"patch.weight": both[:, :3] + both[:, 3:], "patch.bias": w["patch_embed.proj.bias"]}
    each = {"norm2": "norm2", "fc1": "mlp.fc1", "ffn_ln": "mlp.ffn_ln", "fc2": "mlp.fc2"}
    merge = {"norm": "norm", "reduction": "reduction"}
    for i, names in enumerate((each, merge, each, merge)):
        for mine, its in names.items():
            weight = w[f"blocks.{i}.{its}.weight"]
            is_matrix = weight.dim() == 4 and mine != "reduction"
            new[f"early.{i}.{mine}.weight"] = weight[:, :, 0, 0] if is_matrix else weight
            new[f"early.{i}.{mine}.bias"] = w[f"blocks.{i}.{its}.bias"]
    return new


def _layer(w: dict[str, Tensor], i: int, *, has_experts: bool) -> dict[str, Tensor]:
    mine, its = f"blocks.{i}.", f"blocks.{i + 4}."
    same = ("norm1.weight", "norm1.bias", "norm2.weight", "norm2.bias", "gamma_1", "gamma_2")
    new = {mine + name: w[its + name] for name in same}
    for p in "qkv":
        new[f"{mine}{p}.weight"] = w[f"{its}attn.{p}_proj.weight"]
    for part in ("weight", "bias"):
        new[f"{mine}proj.{part}"] = w[f"{its}attn.proj.{part}"]
    new |= {f"{mine}q.bias": w[f"{its}attn.q_bias"], f"{mine}v.bias": w[f"{its}attn.v_bias"]}
    where, sep = ("experts.", "_") if has_experts else ("mlp.", ".")
    for j in "123":
        new[f"{mine}w{j}"] = w[f"{its}{where}w{j}{sep}weight"].transpose(-1, -2)
        bias = w[f"{its}{where}w{j}{sep}bias"]
        new[f"{mine}b{j}"] = bias[:, None] if has_experts else bias[None]
    for part in ("weight", "bias"):
        new[f"{mine}ffn_ln.{part}"] = w[f"{its}{where}ffn_ln.{part}"]
    if has_experts:
        new[mine + "slots.weight"] = w[its + "to_slot_embeds.0.weight"]
        new[mine + "slot_gamma"] = w[its + "to_slot_embeds.2.gamma"]
    return new


def load(weights: dict[str, Tensor]) -> tuple[Template, Search]:
    """Build both parts with the weights of the authors."""
    w = {k.removeprefix("encoder.body."): v.float() for k, v in weights.items()}
    places = w["pos_embed"]
    new = _early(w) | {
        "place_x": places[:, :196] + w["search_token"],
        "place_z": places[:, 196:],
        "first": w["cls_token"],
        "text": _no_words(w),
        "outside": w["template_background_token"],
        "inside": w["template_foreground_token"],
        "fc_norm.weight": w["fc_norm.weight"],
        "fc_norm.bias": w["fc_norm.bias"],
    }
    for i in range(LAYERS):
        new |= _layer(w, i, has_experts=i == LAYERS - 1)
    body = Body()
    body.load_state_dict({k: new.pop(k).reshape(v.shape) for k, v in body.state_dict().items()})
    assert not new, list(new)
    search = Search(body)
    for branch in ("ctr", "offset", "size"):
        head = getattr(search, branch)
        for i in range(4):
            # The normalization after each step becomes part of it.
            p = f"decoder.conv{i + 1}_{branch}."
            scale = w[p + "1.weight"] / (w[p + "1.running_var"] + 1e-5).sqrt()
            head[2 * i].weight.data = w[p + "0.weight"] * scale[:, None, None, None]
            head[2 * i].bias.data = (w[p + "0.bias"] - w[p + "1.running_mean"]) * scale + w[
                p + "1.bias"
            ]
        head[8].weight.data = w[f"decoder.conv5_{branch}.weight"]
        head[8].bias.data = w[f"decoder.conv5_{branch}.bias"]
    return Template(body).eval(), search.eval()
