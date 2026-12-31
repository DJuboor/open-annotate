"""Makes the media files that the tests process, so that their real numbers are known."""

import base64
import io
import json
import struct
import subprocess
import zipfile
import zlib
from pathlib import Path

import laspy
import numpy as np
from PIL import Image, ImageDraw


def photo(width: int = 640, height: int = 480) -> Image.Image:
    """Return an image with a red corner at the top left, a blue one at the bottom right."""
    across = np.linspace(40, 200, width)[None, :].repeat(height, 0)
    down = np.linspace(40, 200, height)[:, None].repeat(width, 1)
    image = Image.fromarray(np.stack([across, down, across[::-1]], 2).astype(np.uint8))
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, width // 5, height // 5), "red")
    draw.rectangle((width * 4 // 5, height * 4 // 5, width, height), "blue")
    return image


def encoded(image: Image.Image, kind: str, **options) -> bytes:
    """Return an image as a file."""
    file = io.BytesIO()
    image.save(file, kind, **options)
    return file.getvalue()


def pdf(*pages: list[str]) -> bytes:
    """Return a PDF with these lines on its pages."""
    parts = ["<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"]
    kids = " ".join(f"{3 + 2 * n} 0 R" for n in range(len(pages)))
    parts.append(f"<</Type/Pages/Count {len(pages)}/MediaBox[0 0 400 600]/Kids[{kids}]>>")
    for n, lines in enumerate(pages):
        fonts = "/Resources<</Font<</F 1 0 R>>>>"
        parts.append(f"<</Type/Page/Parent 2 0 R{fonts}/Contents {4 + 2 * n} 0 R>>")
        said = "".join(f"({line}) Tj T* " for line in lines)
        drawn = f"BT /F 12 Tf 14 TL 40 500 Td {said}ET"
        parts.append(f"<</Length {len(drawn)}>>stream\n{drawn}\nendstream")
    parts.append("<</Type/Catalog/Pages 2 0 R>>")
    body, places = "%PDF-1.4\n", "0000000000 65535 f \n"
    for n, part in enumerate(parts, 1):
        places += f"{len(body):010} 00000 n \n"
        body += f"{n} 0 obj\n{part}\nendobj\n"
    size = len(parts) + 1
    end = f"trailer<</Size {size}/Root {len(parts)} 0 R>>\nstartxref\n{len(body)}\n%%EOF"
    return f"{body}xref\n0 {size}\n{places}{end}".encode()


def turned_jpeg(orientation: int) -> bytes:
    """Return the photo as a camera held sideways stores it, with the EXIF that undoes it."""
    stored = {6: Image.Transpose.ROTATE_90, 3: Image.Transpose.ROTATE_180}[orientation]
    exif = Image.Exif()
    exif[0x0112] = orientation
    return encoded(photo().transpose(stored), "JPEG", exif=exif, quality=95)


# What an iPhone held upright stores: 96 x 64 pixels and a turn. People see red above blue. It was
# made with sips on a Mac, as nothing here can write such a file.
IPHONE_PHOTO = base64.b64decode(
    "AAAAJGZ0eXBoZWljAAAAAG1pZjFNaVBybWlhZk1pSEJoZWljAAABwW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QA"
    "AAAAAAAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAADnBpdG0AAAAAAAEAAAA4aWlu"
    "ZgAAAAAAAgAAABVpbmZlAgAAAAABAABodmMxAAAAABVpbmZlAgAAAQACAABFeGlmAAAAABppcmVmAAAAAAAAAA5jZHNj"
    "AAIAAQABAAAA5GlwcnAAAADDaXBjbwAAABNjb2xybmNseAACAAIABoAAAAAMY2xsaQDLAEAAAAAUaXNwZQAAAAAAAABg"
    "AAAAQAAAAAlpcm90AwAAABBwaXhpAAAAAAMICAgAAABvaHZjQwEDcAAAALAAAAAAAB7wAPz9+PgAAAsDoAABABdAAQwB"
    "//8DcAAAAwCwAAADAAADAB5wJKEAAQAiQgEBA3AAAAMAsAAAAwAAAwAeoBQgQcEPiHuRZVNwICBgCKIAAQAIRAHAaLIR"
    "FNkAAAAZaXBtYQAAAAAAAAABAAEGgQIDBYaEAAAALGlsb2MAAAAARAAAAgABAAAAAQAAAhkAAAAyAAIAAAABAAAB9QAA"
    "ACQAAAABbWRhdAAAAAAAAABmAAAABkV4aWYAAE1NACoAAAAIAAEBEgADAAAAAQAGAAAAAAAAAAAALigBr6NB59R/9NF/"
    "4BgW5837/B6rsDZ+8bTeh3/8A4/5fhfoq3vQlVs2PhM1+4A="
)


def bomb(side: int = 60_000) -> bytes:
    """Return a small PNG that says it is enormous."""

    def chunk(kind: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
        )

    header = struct.pack(">IIBBBBB", side, side, 8, 2, 0, 0, 0)
    rows = zlib.compress(bytes(1_000_000))
    return (
        b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", rows) + chunk(b"IEND", b"")
    )


def ffmpeg(*arguments: str, folder: Path, name: str) -> bytes:
    """Make a file with ffmpeg and return it."""
    path = folder / name
    subprocess.run(["ffmpeg", "-v", "error", "-y", *arguments, str(path)], check=True)
    return path.read_bytes()


# The brightness of frame n is 16 + 4n, so a decoded frame says which one it is.
NUMBERED = "color=black:s=320x180:r={rate}:d=2,format=yuv420p,geq=lum='16+4*N':cb=128:cr=128"
H264 = ("-c:v", "libx264", "-preset", "ultrafast", "-crf", "10", "-pix_fmt", "yuv420p")


def numbered_video(folder: Path, name: str = "steady.mp4", *more: str, rate: int = 25) -> bytes:
    """Return a video of two seconds in which every frame can be told from the others."""
    source = ("-f", "lavfi", "-i", NUMBERED.format(rate=rate))
    return ffmpeg(*source, *(more or H264), folder=folder, name=name)


def brightness_of_frames(data: bytes, folder: Path) -> np.ndarray:
    """Return the mean brightness of each frame of a video, as stored."""
    path = folder / "decode.mp4"
    path.write_bytes(data)
    size = ("-vf", "scale=16:16", "-pix_fmt", "yuv420p", "-fps_mode", "passthrough")
    found = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), *size, "-f", "rawvideo", "-"],
        check=True,
        capture_output=True,
    )
    return np.frombuffer(found.stdout, np.uint8).reshape(-1, 384)[:, :256].mean(axis=1)


def tone(folder: Path, name: str, *more: str, seconds: float = 2) -> bytes:
    """Return silence for the first half and a loud tone for the second."""
    sound = f"aevalsrc='0.8*sin(2*PI*440*t)*gte(t,{seconds / 2})':s=44100:d={seconds}"
    return ffmpeg("-f", "lavfi", "-i", sound, *more, folder=folder, name=name)


# --- Point clouds ------------------------------------------------------------------------

POINTS = np.array(
    [(-10, -5, 0), (10, -5, 1), (10, 5, 2), (-10, 5, 3), (0, 0, 4), (2.5, 1.25, -1)], np.float32
)
INTENSITY = np.array([0, 10, 20, 30, 40, 50], np.float32)
COLORS = np.array(
    [(255, 0, 0), (0, 255, 0), (0, 0, 255), (9, 8, 7), (1, 2, 3), (255, 255, 255)], np.uint8
)


def _packed_colors() -> np.ndarray:
    red, green, blue = COLORS.astype(np.uint32).T
    return (red << 16 | green << 8 | blue).view(np.float32)


def _pcd_header(encoding: str, n: int) -> bytes:
    return (
        "# .PCD v0.7 - Point Cloud Data file format\nVERSION 0.7\n"
        "FIELDS x y z _ intensity rgb\nSIZE 4 4 4 1 4 4\nTYPE F F F U F F\nCOUNT 1 1 1 4 1 1\n"
        f"WIDTH {n}\nHEIGHT 1\nVIEWPOINT 0 0 0 1 0 0 0\nPOINTS {n}\nDATA {encoding}\n"
    ).encode()


def _lzf(data: bytes) -> bytes:
    """Compress with LZF: repeats of three bytes or more, and the rest as it is."""
    result, plain, seen, place = bytearray(), bytearray(), {}, 0

    def flush() -> None:
        for start in range(0, len(plain), 32):
            piece = plain[start : start + 32]
            result.append(len(piece) - 1)
            result.extend(piece)
        plain.clear()

    while place < len(data):
        found = seen.get(data[place : place + 3])
        seen[data[place : place + 3]] = place
        if found is None or place - found > 8192 or place + 3 > len(data):
            plain.append(data[place])
            place += 1
            continue
        length = 3
        while place + length < len(data) and length < 264:
            if data[found + length] != data[place + length]:
                break
            length += 1
        flush()
        back = place - found - 1
        if length - 2 < 7:
            result.append((length - 2) << 5 | back >> 8)
        else:
            result.extend((7 << 5 | back >> 8, length - 9))
        result.append(back & 255)
        place += length
    flush()
    return bytes(result)


def pcd(encoding: str) -> bytes:
    """Return the points as a PCD file, with one more that is NaN and padding between fields."""
    kinds = [("xyz", "<f4", 3), ("pad", "u1", 4), ("intensity", "<f4"), ("rgb", "<f4")]
    records = np.zeros(len(POINTS) + 1, kinds)
    records["xyz"] = [*POINTS, (np.nan, 0, 0)]
    records["intensity"][:-1], records["rgb"][:-1] = INTENSITY, _packed_colors()
    header = _pcd_header(encoding, len(records))
    if encoding == "ascii":
        lines = [
            " ".join([*(f"{v:g}" for v in r["xyz"]), "0 0 0 0", f"{r['intensity']:g}"])
            + f" {r['rgb']:.9g}"
            for r in records
        ]
        return header + "\n".join(lines).encode() + b"\n"
    if encoding == "binary":
        return header + records.tobytes()
    columns = [records["xyz"][:, i] for i in range(3)]
    columns += [records["pad"], records["intensity"], records["rgb"]]
    data = b"".join(column.tobytes() for column in columns)
    packed = _lzf(data)
    return header + struct.pack("<II", len(packed), len(data)) + packed


def ply(encoding: str) -> bytes:
    """Return the points as a PLY file, with a face after them and another element before."""
    header = (
        f"ply\nformat {encoding} 1.0\ncomment made for a test\nelement camera 1\n"
        f"property float focal\nelement vertex {len(POINTS)}\n"
        "property float x\nproperty float y\nproperty float z\n"
        "property uchar red\nproperty uchar green\nproperty uchar blue\n"
        "element face 1\nproperty list uchar int vertex_indices\nend_header\n"
    ).encode()
    if encoding == "ascii":
        rows = [
            f"{x:g} {y:g} {z:g} {r} {g} {b}"
            for (x, y, z), (r, g, b) in zip(POINTS, COLORS, strict=True)
        ]
        return header + "\n".join(["35", *rows, "3 0 1 2", ""]).encode()
    order = "<" if "little" in encoding else ">"
    records = np.zeros(len(POINTS), [("xyz", f"{order}f4", 3), ("rgb", "u1", 3)])
    records["xyz"], records["rgb"] = POINTS, COLORS
    face = struct.pack(f"{order}Biii", 3, 0, 1, 2)
    return header + struct.pack(f"{order}f", 35) + records.tobytes() + face


def las(folder: Path, name: str) -> bytes:
    """Return the points as a LAS or LAZ file, somewhere in a national grid."""
    file = laspy.create(point_format=3, file_version="1.4")
    file.header.scales, file.header.offsets = [0.001] * 3, [500_000, 4_000_000, 0]
    file.x, file.y, file.z = (POINTS + np.array(LAS_ORIGIN)).T
    file.intensity = INTENSITY.astype(np.uint16) * 1000
    file.red, file.green, file.blue = COLORS.astype(np.uint16).T * 257
    file.write(str(folder / name))
    return (folder / name).read_bytes()


LAS_ORIGIN = (512_345.0, 4_123_456.0, 100.0)


def kitti(columns: int = 4) -> bytes:
    """Return the points as KITTI stores them, or nuScenes with five columns."""
    rows = np.zeros((len(POINTS), columns), "<f4")
    rows[:, :3], rows[:, 3] = POINTS, INTENSITY
    return rows.tobytes()


# --- Drives ------------------------------------------------------------------------------


def zipped(files: dict[str, bytes | str]) -> bytes:
    """Return a ZIP with these files."""
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    return out.getvalue()


# A camera that looks along x: 100 pixels to the left of the middle is a meter at 7 meters.
CAMERA = [[100, -700, 0, 0], [50, 0, -700, 0], [1, 0, 0, 0]]


def drive(poses: list[list[list[float]]]) -> bytes:
    """Return a drive with a scan and a picture for each pose, described by a drive.json."""
    scans = [
        {"file": f"lidar/{i}.bin", "pose": pose, "images": {"front": f"camera/{i}.jpg"}}
        for i, pose in enumerate(poses)
    ]
    about = {"fps": 5, "scans": scans, "cameras": {"front": CAMERA}}
    picture = io.BytesIO()
    Image.new("RGB", (200, 100), (200, 30, 30)).save(picture, "JPEG")
    files: dict[str, bytes | str] = {"trip/drive.json": json.dumps(about)}
    for i in range(len(poses)):
        files |= {f"trip/lidar/{i}.bin": kitti(), f"trip/camera/{i}.jpg": picture.getvalue()}
    return zipped(files)
