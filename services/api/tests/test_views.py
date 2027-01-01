"""What the model that knows pictures gets to see of a video, a scan, a cloud and a large map."""

from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from openannotate_server.alike import views
from openannotate_server.media.pointclouds import Cloud, pieces_of
from openannotate_server.media.volumes import measure_volume
from tests.sample_files import H264, ffmpeg
from tests.sample_scans import nifti_file


@pytest.mark.parametrize(("seconds", "key_every"), [(3, 250), (40, 20), (40, 1000)])
async def test_frames_of_a_video(tmp_path: Path, seconds: int, key_every: int):
    """Given a short clip, one with key frames and one without, there are 8 different frames."""
    source = f"testsrc2=size=320x240:rate=10:duration={seconds}"
    made = ("-f", "lavfi", "-i", source, *H264, "-g", str(key_every))
    ffmpeg(*made, folder=tmp_path, name="a.mp4")
    found = await views.frames(f"file:{tmp_path}/a.mp4", seconds, "video/mp4")
    assert len({f.tobytes() for f in found}) == 8
    assert {(f.size, f.mode) for f in found} == {((224, 224), "RGB")}


@pytest.mark.parametrize(("depth", "expected"), [(40, 9), (4, 4), (1, 1)])
def test_slices_of_a_scan(tmp_path: Path, depth: int, expected: int):
    """Given a bright block, slices show it, in proportion when seen from the front."""
    voxels = np.zeros((60, 50, depth), np.int16)
    voxels[5:55, 5:45] = np.arange(40)[None, :, None] + 100
    (tmp_path / "a.nii.gz").write_bytes(nifti_file(voxels, np.diag([1.0, 1, 3, 1])))
    copy = measure_volume(tmp_path / "a.nii.gz", tmp_path).files["view_key"].read_bytes()
    found = views.slices(copy)
    assert len(found) == expected and {f.size for f in found} == {(224, 224)}
    assert all(np.asarray(f).any() for f in found)
    if depth == 40:  # 120 mm high and 60 wide: bands on both sides stay black
        assert not np.asarray(found[4])[:, :50].any()


def _cloud(points: np.ndarray) -> bytes:
    return b"".join(pieces_of(Cloud(len(points), points, None, None)))


def test_sides_of_a_cloud():
    """Given a long box with a stray point, each side shows all of the box, and none the same."""
    points = np.random.default_rng(0).random((5000, 3)) * (4, 1, 1)
    points[0] = 1000
    found = views.sides(_cloud(points))
    assert len({f.tobytes() for f in found}) == 4
    drawn = np.asarray(found[1])[..., 0] > 0
    assert drawn.any(0).sum() > 100 and not drawn[:, 0].any() and not drawn[0].any()
    alone = views.sides(_cloud(np.ones((1, 3))))
    assert np.asarray(alone[0]).any(), "a single point is drawn as well"


def test_parts_of_a_large_picture():
    """Given a picture that gets brighter to the right, its 16 parts go row by row."""
    picture = Image.fromarray(np.repeat(np.arange(400, dtype=np.uint16)[None] // 2, 200, 0))
    means = [np.asarray(p).mean() for p in views.parts(picture.convert("L"))]
    assert len(means) == 16
    assert means[0] < means[1] < means[2] < means[3] and means[4:8] == pytest.approx(means[:4])
