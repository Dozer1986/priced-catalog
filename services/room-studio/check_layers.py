# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "pillow", "opencv-python-headless==4.11.0.86"]
# ///
"""Compare compose(view, look_options) against full Blender renders of each look."""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

os.environ["OPENCV_IO_ENABLE_OPENEXR"] = "1"

import cv2
import numpy as np

from layers import compose, show


def main(job_dir: Path | None = None) -> int:
    jdir = job_dir or Path.cwd()
    design = json.loads((jdir / "design.json").read_text(encoding="utf-8"))
    looks = design.get("looks", [])
    views = design.get("views", [])

    failed = False
    for li, look in enumerate(looks):
        opts = look.get("options", [])
        for v in views:
            vid = v["id"]
            full_exr = jdir / "gen" / vid / f"full_{li}.exr"
            arr = cv2.imread(str(full_exr), -1)
            if arr is None:
                raise FileNotFoundError(f"Missing full reference render: {full_exr}")
            ref = np.clip(show(arr[..., :3][..., ::-1].astype(np.float32)) + 0.5, 0, 255).astype(np.uint8)
            comp = compose(vid, opts, jdir)
            diff = np.abs(comp.astype(np.int16) - ref.astype(np.int16))
            med = float(np.median(diff))
            p95 = float(np.percentile(diff, 95))
            ok = med < 3.0 and p95 < 12.0
            status = "OK" if ok else "FAIL"
            print(f"{status} look={li} ({look['name']}) view={vid}: median={med:.2f} p95={p95:.2f}")
            if not ok:
                failed = True
    return 1 if failed else 0


if __name__ == "__main__":
    arg = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    raise SystemExit(main(arg))
