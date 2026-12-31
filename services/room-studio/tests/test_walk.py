"""Tests for walk fallback reliability, layer handling, and page build."""
from __future__ import annotations

import copy
import json
import os
import stat
import sys
from pathlib import Path

import cv2
import numpy as np
import pytest
from PIL import Image

import claude_steps
import worker
from build_page import build_page
from claude_steps import ClaudeStepError, _validate_design_payload, run_design
from jobs import plan_jobs, write_hash
from layers import build_layers
from schema import ValidationError as SchemaValidationError
from walk import REQUIRED_AVATAR_FILES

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
    tmp_path.mkdir(parents=True, exist_ok=True)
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


def test_layers_skips_stale_walk_and_removes_old_sheets(tmp_path: Path, monkeypatch, capsys):
    jdir = _minimal_job(tmp_path, with_walk=True)
    old_design = json.loads((jdir / "design.json").read_text(encoding="utf-8"))
    old_design["walk"] = {"view": "v1", "points": [[54, 70], [44, 56], [30, 42]]}
    room = json.loads((jdir / "room.json").read_text(encoding="utf-8"))

    # Write walk EXRs and hashes matching the OLD path, plus old WebP sheets on disk
    engine_dir = Path(__file__).resolve().parent.parent
    old_jobs = [j for j in plan_jobs(room, old_design, engine_dir) if j.walk_frame is not None]
    for j in old_jobs:
        exr = jdir / "gen" / j.view_id / j.filename
        exr.parent.mkdir(parents=True, exist_ok=True)
        exr.write_bytes(b"fake")
        write_hash(jdir, j)

    img_dir = jdir / "site" / "img" / "v1"
    img_dir.mkdir(parents=True, exist_ok=True)
    Image.new("RGBA", (30, 30), (100, 100, 100, 200)).save(img_dir / "walk.webp")
    Image.new("RGB", (30, 30), (240, 240, 240)).save(img_dir / "walk_shadow.webp")
    (jdir / "site" / "boxes.json").write_text(json.dumps({
        "LIGHTS": [],
        "KEEP": {},
        "views": {},
        "walk": {"view": "v1", "sheet": "walk.webp", "shadow": "walk_shadow.webp"},
    }), encoding="utf-8")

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
    monkeypatch.setattr(cv2, "imread", lambda path, *_a: fake_exrs.get(Path(path).name, room_arr))

    # design.json has the NEW walk path -> all walk EXRs from old path are stale
    boxes = build_layers(jdir)
    assert "walk" not in boxes
    assert not (img_dir / "walk.webp").exists()
    assert not (img_dir / "walk_shadow.webp").exists()
    assert "walk layers skipped" in capsys.readouterr().out


def test_claude_bad_walk_becomes_null_while_other_error_fails(tmp_path: Path, monkeypatch, capsys):
    example_dir = Path(__file__).resolve().parent.parent / "example"
    room = json.loads((example_dir / "room.json").read_text(encoding="utf-8"))
    base_design = json.loads((example_dir / "design.json").read_text(encoding="utf-8"))
    for opt in base_design["options"]:
        opt.setdefault("work", "skilled")
        opt.setdefault("drying_days", 0)

    # 1) Bad walk alone -> walk becomes null and logs
    bad_walk = copy.deepcopy(base_design)
    bad_walk["walk"] = {"view": "no_such_view", "points": [[54, 72], [44, 56]]}
    fixed = _validate_design_payload(bad_walk, room)
    assert fixed["walk"] is None
    assert "walk" in capsys.readouterr().err.lower()

    # 2) Bad walk + another error -> still fails
    both_bad = copy.deepcopy(bad_walk)
    both_bad["looks"] = [both_bad["looks"][0]]
    with pytest.raises(ValueError, match="looks"):
        _validate_design_payload(both_bad, room)

    both_schema_bad = copy.deepcopy(bad_walk)
    both_schema_bad["views"] = []
    with pytest.raises(SchemaValidationError):
        _validate_design_payload(both_schema_bad, room)

    # 3) run_design with bad walk only -> succeeds on 1st attempt without retry, logs to design.log
    jdir = tmp_path / "job-claude-walk"
    (jdir / "photos").mkdir(parents=True)
    Image.new("RGB", (64, 48), (120, 120, 120)).save(jdir / "photos" / "photo_01.jpg")
    (jdir / "job.json").write_text(json.dumps({"title": "Laundry", "wishes": ""}), encoding="utf-8")
    (jdir / "room.json").write_text(json.dumps(room), encoding="utf-8")
    cnt_file = tmp_path / "claude_calls.txt"
    fake_claude = tmp_path / "fake_claude.py"
    fake_claude.write_text(
        f"""#!{sys.executable}
import json, sys
from pathlib import Path
sys.stdin.read()
c = Path({str(cnt_file)!r})
n = int(c.read_text()) + 1 if c.exists() else 1
c.write_text(str(n))
print({json.dumps(bad_walk)!r})
""",
        encoding="utf-8",
    )
    fake_claude.chmod(fake_claude.stat().st_mode | stat.S_IXUSR)
    monkeypatch.setenv("CLAUDE_BIN", str(fake_claude))

    out_path = run_design(jdir)
    assert json.loads(out_path.read_text(encoding="utf-8"))["walk"] is None
    assert int(cnt_file.read_text()) == 1
    assert "[walk]" in (jdir / "logs" / "design.log").read_text(encoding="utf-8")

    # 4) run_design with bad walk AND another error -> fails after retries
    cnt_file.unlink()
    fake_claude_fail = tmp_path / "fake_claude_fail.py"
    fake_claude_fail.write_text(
        f"""#!{sys.executable}
import json, sys
from pathlib import Path
sys.stdin.read()
c = Path({str(cnt_file)!r})
n = int(c.read_text()) + 1 if c.exists() else 1
c.write_text(str(n))
print({json.dumps(both_bad)!r})
""",
        encoding="utf-8",
    )
    fake_claude_fail.chmod(fake_claude_fail.stat().st_mode | stat.S_IXUSR)
    monkeypatch.setenv("CLAUDE_BIN", str(fake_claude_fail))
    with pytest.raises(ClaudeStepError):
        run_design(jdir)
    assert int(cnt_file.read_text()) == claude_steps.MAX_ATTEMPTS


def _make_fake_avatar(avatar_src: Path) -> None:
    avatar_src.mkdir(parents=True, exist_ok=True)
    for fname in REQUIRED_AVATAR_FILES:
        (avatar_src / fname).write_bytes(b"avatar-data")


@pytest.mark.parametrize("mode", ["missing_avatar", "walk_fail", "walk_timeout"])
def test_worker_render_walk_failures_never_fail_step(tmp_path: Path, monkeypatch, mode: str):
    jdir = _minimal_job(tmp_path / "job", with_walk=True)
    # Pre-existing stale avatar folder should be cleaned before --full-looks
    (jdir / "avatar").mkdir(parents=True, exist_ok=True)
    (jdir / "avatar" / "stale.txt").write_text("stale", encoding="utf-8")

    empty_avatar = tmp_path / "empty_avatar"
    empty_avatar.mkdir()
    good_avatar = tmp_path / "good_avatar"
    _make_fake_avatar(good_avatar)
    monkeypatch.setenv("ROOM_STUDIO_AVATAR", str(empty_avatar if mode == "missing_avatar" else good_avatar))

    calls_log = tmp_path / "render_calls.json"
    calls_log.write_text("[]", encoding="utf-8")
    fake_render = tmp_path / "fake_render.py"
    fake_render.write_text(
        f"""#!{sys.executable}
import json, sys, time
from pathlib import Path
cwd = Path.cwd()
args = sys.argv[1:]
calls = json.loads(Path({str(calls_log)!r}).read_text())
calls.append({{"args": args, "has_avatar": (cwd / "avatar").is_dir()}})
Path({str(calls_log)!r}).write_text(json.dumps(calls))
if "--walk" in args:
    if {mode!r} == "walk_timeout":
        time.sleep(5.0)
    print("simulated walk crash", file=sys.stderr)
    sys.exit(2)
""",
        encoding="utf-8",
    )
    fake_render.chmod(fake_render.stat().st_mode | stat.S_IXUSR)
    monkeypatch.setattr(worker, "_render_bin", lambda: str(fake_render))
    if mode == "walk_timeout":
        monkeypatch.setattr(worker, "WALK_RENDER_TIMEOUT_SEC", 0.25)

    msg = worker._step_render(jdir)
    assert "Rendered" in msg
    assert not (jdir / "avatar").exists()

    calls = json.loads(calls_log.read_text())
    log_txt = (jdir / "logs" / "render.log").read_text(encoding="utf-8")
    if mode == "missing_avatar":
        assert calls == [{"args": ["render.py", "--full-looks"], "has_avatar": False}]
        assert "avatar files missing" in log_txt
    else:
        assert calls == [
            {"args": ["render.py", "--full-looks"], "has_avatar": False},
            {"args": ["render.py", "--walk"], "has_avatar": True},
        ]
        assert "[walk] walk render failed" in log_txt
        if mode == "walk_timeout":
            assert "[timeout]" in log_txt
        else:
            assert "[exit] 2" in log_txt
