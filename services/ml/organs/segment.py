"""One look at one scan, as a process of its own.

TotalSegmentator takes several GB while it works, and gives them back only when its process ends.
It also cannot be interrupted, and a process can.

    python -m organs.segment scan.nii.gz found.nii.gz '{"task": "total", "device": "mps", ...}'
"""

import json
import os
import sys
from pathlib import Path


def prepare() -> None:
    """Keep TotalSegmentator from telling its makers about each use, which it does by default."""
    home = Path(os.environ["TOTALSEG_HOME_DIR"])
    home.mkdir(parents=True, exist_ok=True)
    quiet = {"totalseg_id": "none", "send_usage_stats": False, "prediction_counter": 0}
    (home / "config.json").write_text(json.dumps(quiet | {"statistics_disclaimer_shown": True}))
    if os.environ.get("OA_ML_OFFLINE"):
        from totalsegmentator import libs

        def refuse(_url: str, target: Path) -> None:
            sys.exit(f"the model for this is not in {target}, and OA_ML_OFFLINE is set")

        libs.download_url_and_unpack = refuse


def main() -> None:
    """Find what one task finds in a scan. Each voxel gets the number of what is there."""
    import nibabel
    from totalsegmentator.python_api import totalsegmentator

    source, target, options = sys.argv[1:]
    found = totalsegmentator(
        nibabel.load(source), None, ml=True, quiet=True, nr_thr_saving=1, **json.loads(options)
    )
    nibabel.save(found, target)


if __name__ == "__main__":
    prepare()
    main()
