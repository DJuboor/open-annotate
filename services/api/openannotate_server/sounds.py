"""The sound of a recording as it is in the file, part by part, for the spectrogram.

Browsers decode only whole files, and cut off what is above 24 kHz in the copies that they play. An
hour of a forest, or a bat at 384,000 samples a second, is read here in the parts that are seen.
"""

from dataclasses import dataclass

import numpy as np

from openannotate_server.media.ffmpeg import pieces_of, rate_of
from openannotate_server.media.files import Source
from openannotate_server.models import Item, StorageConnection
from openannotate_server.storage import UPLOADS

MOST_SAMPLES = 1 << 22  # in one answer, which are 8 MB
LONGEST_SPAN = 1 << 26  # samples from the first to the last, 23 minutes at 48,000 a second
_COPY_RATE = 48_000

_rates: dict[str, int] = {}  # by the address of the file


@dataclass
class Sound:
    """Samples as 16-bit numbers, in which 32,767 stands for the loudest of them."""

    samples: bytes
    rate: int
    loudest: float


async def sound_in(
    item: Item,
    connection: StorageConnection | None,
    *,
    start: int,
    length: int,
    count: int,
    every: int,
    channel: int | None,
) -> Sound:
    """Return pieces of a recording at the rate of its file.

    Raises:
        Unreadable: If the file has no sound, or is not there any more.
        Unreachable: If its storage did not answer.
    """
    uri = item.uri or ""
    async with Source(uri, connection).address() as original:
        if uri not in _rates:
            if len(_rates) > 10_000:
                _rates.clear()
            _rates[uri] = await rate_of(original, item.media_type)
        rate = _rates[uri]
        # Labels were made while the copy played, and it is the one in which every place is exact.
        copy = UPLOADS + item.view_key if item.view_key and rate <= _COPY_RATE else None
        async with Source(copy or uri, connection).address() as address:
            samples = await pieces_of(
                address,
                item.media_type,
                rate,
                start=start,
                length=length,
                count=count,
                every=every,
                channel=channel,
            )
    loudest = float(np.abs(samples).max(initial=0)) or 1.0
    return Sound((samples * (32_767 / loudest)).astype("<i2").tobytes(), rate, loudest)
