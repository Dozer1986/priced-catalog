"""Tests for walk fallback reliability, layer handling, and page build."""
from __future__ import annotations

import copy
import json
import os
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

from build_page import build_page
from claude_steps import _validate_design_payload
from layers import build_layers

os.environ["OPENCV_IO_ENABLE_OPENEXR"] = "1"

EXAMPLE_DIR = Path(__file__).resolve().parent.parent / "example"


def _minimal_job(tmp_path: Path, *, with_walk: bool = True) -> Path:
    room = json.loads((EXAMPLE_DIR / "room.json").read_text(encoding="utf-8"))
    design = {
        "version": 1,
        "title": "Walk test",
        "options": [
            {"id": "shelf1", "name": "Shelf", "parts": [{"part": "shelf", "wall": "back", "at": 2, "z": 70, "size": [24, 10, 1.5]}], "hours": 1, "materials": 50, "work": "basic", "drying_days": 0},
        ],
        "looks": [
            {"name": "With shelf", "options": ["shelf1"]},
            {"name": "Bare", "options": []},
        ],
        "views": [
            {"id": "v1", "name": "Main", "eye": [84, 60, 62], "look_at": [0, 40, 40], "fov": 78, "size": [64, 48]},
        ],
        "stops": [],
        "walk": {"view": "v1", "points": [[54, 72], [44, 56], [30, 42]]} if with_walk else None,
    }
    prices = {
        "area": "Carmel",
        "rates": {"basic": 65, "skilled": 85, "specialty": 100},
        "drive": 200,
        "smallest_visit": 125,
        "material_fee": 0.15,
        "sales_tax": 0.07,
        "read_on": "2026-12-30",
    }
    (tmp_path / "room.json").write_text(json.dumps(room), encoding="utf-8")
    (tmp_path / "design.json").write_text(json.dumps(design), encoding="utf-8")
    (tmp_path / "prices.json").write_text(json.dumps(prices), encoding="utf-8")
    return tmp_path


def _write_synthetic_site(job_dir: Path, *, walk_meta: dict | None = None) -> None:
    img_dir = job_dir / "site" / "img" / "v1"
    img_dir.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (64, 48), (180, 170, 160)).save(img_dir / "room.webp", quality=80)
    Image.new("RGBA", (20, 10), (120, 90, 60, 255)).save(img_dir / "opt_shelf1.webp", quality=80)
    boxes = {
        "LIGHTS": [],
        "KEEP": {},
        "views": {
            "v1": {
                "size": [64, 48],
                "layers": {"room": [0, 0, 64, 48], "opt_shelf1": [10, 5, 30, 15]},
                "stack": [["room", "over", []], ["opt_shelf1", "over", ["shelf1"]]],
            }
        },
    }
    if walk_meta is not None:
        boxes["walk"] = walk_meta
    (job_dir / "site" / "boxes.json").write_text(json.dumps(boxes), encoding="utf-8")


def test_page_builds_without_walk(tmp_path: Path):
    jdir = _minimal_job(tmp_path, with_walk=False)
    _write_synthetic_site(jdir, walk_meta=None)
    html_path = build_page(jdir)
    txt = html_path.read_text(encoding="utf-8")
    assert 'class="walk-btn' not in txt
    assert 'class="walk-person"' not in txt
    assert '"WALK":null' in txt


def test_page_builds_with_broken_walk_files(tmp_path: Path, capsys):
    jdir = _minimal_job(tmp_path, with_walk=True)
    walk_meta = {
        "view": "v1",
        "box": [10, 10, 40, 44],
        "frames": 27,
        "columns": 6,
        "sheet": "walk.webp",
        "shadow": "walk_shadow.webp",
        "nearer": {},
    }
    _write_synthetic_site(jdir, walk_meta=walk_meta)

    # 1) Missing walk.webp -> page builds without walk button and logs why
    html_path = build_page(jdir)
    txt = html_path.read_text(encoding="utf-8")
    assert 'class="walk-btn' not in txt
    assert '"WALK":null' in txt
    assert "walk omitted from page" in capsys.readouterr().err

    # 2) Corrupt walk.webp -> page builds without walk button and logs why
    img_dir = jdir / "site" / "img" / "v1"
    (img_dir / "walk.webp").write_bytes(b"corrupt-not-a-webp")
    Image.new("RGB", (60, 50), (255, 255, 255)).save(img_dir / "walk_shadow.webp", quality=80)
    html_path = build_page(jdir)
    txt = html_path.read_text(encoding="utf-8")
    assert 'class="walk-btn' not in txt
    assert '"WALK":null' in txt
    assert "walk omitted from page" in capsys.readouterr().err

    # 3) Valid walk.webp + walk_shadow.webp -> page includes button and canvases
    Image.new("RGBA", (60, 50), (100, 100, 100, 200)).save(img_dir / "walk.webp", quality=80)
    html_path = build_page(jdir)
    txt = html_path.read_text(encoding="utf-8")
    assert 'class="walk-btn' in txt
    assert "Show someone walking in" in txt
    assert 'class="walk-person"' in txt
    assert 'class="walk-shadow multiply"' in txt


def test_layers_skips_missing_walk_exrs(tmp_path: Path, monkeypatch, capsys):
    jdir = _minimal_job(tmp_path, with_walk=True)
    room_arr = np.full((48, 64, 3), 0.5, np.float32)
    mask_arr = np.zeros((48, 64, 3), np.float32)
    mask_arr[5:15, 10:30] = 1.0
    depth_arr = np.full((48, 64, 3), 60.0, np.float32)
    opt_arr = np.full((48, 64, 3), 0.3, np.float32)

    fake_exrs = {
        "room.L.exr": room_arr,
        "opt_shelf1.L.exr": opt_arr,
        "opt_shelf1.M.exr": mask_arr,
        "opt_shelf1.D.exr": depth_arr,
    }
    monkeypatch.setattr(cv2, "imread", lambda path, *_a: fake_exrs.get(Path(path).name))

    boxes = build_layers(jdir)
    assert "walk" not in boxes
    assert "v1" in boxes["views"]
    assert "walk layers skipped" in capsys.readouterr().out


def test_claude_design_payload_accepts_walk_or_null():
    room = json.loads((EXAMPLE_DIR / "room.json").read_text(encoding="utf-8"))
    design = json.loads((EXAMPLE_DIR / "design.json").read_text(encoding="utf-8"))
    for opt in design["options"]:
        opt.setdefault("work", "skilled")
        opt.setdefault("drying_days", 0)

    assert _validate_design_payload(design, room)["walk"] is not None
    d_null = copy.deepcopy(design)
    d_null["walk"] = None
    assert _validate_design_payload(d_null, room)["walk"] is None
