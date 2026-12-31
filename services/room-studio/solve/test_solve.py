"""Tests for Room Studio phase 2 solver."""

from __future__ import annotations

import copy
import json
import math
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from PIL import Image

from .geom import (
    camera_rotation_matrix,
    project_point,
    project_segment,
    room_feature_lookup,
    wall_directions,
)
from .merge import merge_room
from .observations import ValidationError, load_observations, validate_observations
from .proof import render_proof
from .solve import RefusalError, solve_room

EXAMPLE_ROOM_PATH = Path(__file__).resolve().parents[1] / "example" / "room.json"


def _make_synthetic_observations(
    room: dict[str, Any],
    cameras: list[dict[str, Any]],
    *,
    img_dir: Path | None = None,
    noise_px: float = 0.0,
    outlier_frac: float = 0.0,
    seed: int = 42,
) -> tuple[dict[str, Any], list[tuple[int, int]]]:
    """Project visible room features into synthetic cameras, optionally adding noise and wrong marks."""
    rng = np.random.default_rng(seed)
    ceiling_h = float(room["ceiling"]["value"])
    walls = room["walls"]
    turns = [float(w.get("turn", 90.0)) for w in walls]
    lengths = np.array([float(w["length"]["value"]) for w in walls], dtype=float)
    dirs, normals = wall_directions(turns)
    wid_idx = {w["id"]: i for i, w in enumerate(walls)}
    openings = {
        o["id"]: {
            "wall": o["wall"],
            "at": float(o["at"]),
            "width": float(o["width"]),
            "height": float(o["height"]),
            "z": float(o["z"]),
        }
        for o in room.get("openings", [])
    }
    things = {
        t["id"]: {
            "wall": t["wall"],
            "at": float(t["at"]),
            "off": float(t.get("off", 0.0)),
            "z": float(t["z"]),
            "size": [float(v) for v in t["size"]],
            "part": t.get("part", ""),
        }
        for t in room.get("things", [])
    }
    lookup = room_feature_lookup(ceiling_h, lengths, dirs, normals, wid_idx, openings, things)

    # Candidate point & line refs across the room
    point_refs: list[dict[str, Any]] = []
    line_refs: list[dict[str, Any]] = []
    for w in walls:
        wid = w["id"]
        point_refs.append({"type": "corner", "wall": wid, "end": "start", "level": "floor"})
        point_refs.append({"type": "corner", "wall": wid, "end": "start", "level": "ceiling"})
        for edge in ("floor", "ceiling", "start"):
            line_refs.append({"type": "wall_edge", "wall": wid, "edge": edge})
    for oid in openings:
        for c in ("bottom_start", "bottom_end", "top_start", "top_end"):
            point_refs.append({"type": "opening_corner", "id": oid, "corner": c})
        for e in ("bottom", "top", "start", "end"):
            line_refs.append({"type": "opening_edge", "id": oid, "edge": e})
    for tid, th in things.items():
        for u_s in ("start", "end"):
            for v_s in ("wall", "front"):
                for z_s in ("bottom", "top"):
                    point_refs.append({"type": "thing_corner", "id": tid, "corner": f"{u_s}_{v_s}_{z_s}"})

    photos_out: list[dict[str, Any]] = []
    for cam in cameras:
        width, height = cam["size"]
        cam_pos = np.array(cam["eye"], dtype=float)
        r_w2c = camera_rotation_matrix(
            math.radians(cam["yaw"]),
            math.radians(cam["pitch"]),
            math.radians(cam["roll"]),
        )
        f_px = float(cam["focal_px"])

        if img_dir is not None:
            img_dir.mkdir(parents=True, exist_ok=True)
            img_path = img_dir / f"{cam['id']}.jpg"
            Image.new("RGB", (width, height), (45, 52, 64)).save(img_path, quality=90)
            file_rel = str(img_path.relative_to(img_dir.parent))
        else:
            file_rel = f"photos/{cam['id']}.jpg"

        def _in_bounds(uv: np.ndarray, margin: float = 12.0) -> bool:
            return margin <= uv[0] <= width - margin and margin <= uv[1] <= height - margin

        marks: list[dict[str, Any]] = []
        for ref in point_refs:
            pt3d = lookup["get_point"](ref)
            # Check wall front-facing for wall-attached items? Still allow corners & front corners
            uv, zc = project_point(pt3d, cam_pos, r_w2c, f_px, width, height)
            if zc > 6.0 and _in_bounds(uv):
                noisy = uv + rng.normal(0.0, noise_px, size=2)
                noisy = np.clip(noisy, [1.0, 1.0], [width - 1.0, height - 1.0])
                marks.append({"kind": "point", "ref": ref, "px": [float(noisy[0]), float(noisy[1])], "weight": 1.0})

        for ref in line_refs:
            pa, pb = lookup["get_segment"](ref)
            seg = project_segment(pa, pb, cam_pos, r_w2c, f_px, width, height, z_near=6.0)
            if seg is None:
                continue
            ua, ub = seg
            # Sample two interior points along segment that lie inside image bounds
            ts = np.linspace(0.15, 0.85, 8)
            pts_in = [ua + t * (ub - ua) for t in ts if _in_bounds(ua + t * (ub - ua))]
            if len(pts_in) >= 2:
                q1 = pts_in[0] + rng.normal(0.0, noise_px, size=2)
                q2 = pts_in[-1] + rng.normal(0.0, noise_px, size=2)
                if np.linalg.norm(q2 - q1) >= 20.0:
                    q1 = np.clip(q1, [1.0, 1.0], [width - 1.0, height - 1.0])
                    q2 = np.clip(q2, [1.0, 1.0], [width - 1.0, height - 1.0])
                    marks.append(
                        {
                            "kind": "line",
                            "ref": ref,
                            "pts": [[float(q1[0]), float(q1[1])], [float(q2[0]), float(q2[1])]],
                            "weight": 0.8,
                        }
                    )

        photos_out.append(
            {
                "id": cam["id"],
                "file": file_rel,
                "size": [width, height],
                "focal_mm_eq": cam.get("focal_mm_eq", 26.0),
                "marks": marks,
            }
        )

    # Inject wrong marks (5% outliers) deterministically on points/lines
    injected_outliers: list[tuple[int, int]] = []
    if outlier_frac > 0.0:
        candidates: list[tuple[int, int]] = []
        for pi, ph in enumerate(photos_out):
            for mi, m in enumerate(ph["marks"]):
                if m["kind"] in ("point", "line"):
                    candidates.append((pi, mi))
        n_out = max(1, round(outlier_frac * len(candidates)))
        chosen = rng.choice(len(candidates), size=n_out, replace=False)
        for c_idx in chosen:
            pi, mi = candidates[int(c_idx)]
            ph = photos_out[pi]
            w, h = ph["size"]
            m = ph["marks"][mi]
            shift = np.array([95.0, -70.0]) * (w / 1500.0)
            if m["kind"] == "point":
                nx = float(np.clip(m["px"][0] + shift[0], 5.0, w - 5.0))
                ny = float(np.clip(m["px"][1] + shift[1], 5.0, h - 5.0))
                if math.hypot(nx - m["px"][0], ny - m["px"][1]) < 40.0 * (w / 1500.0):
                    nx = float(np.clip(m["px"][0] - shift[0], 5.0, w - 5.0))
                    ny = float(np.clip(m["px"][1] - shift[1], 5.0, h - 5.0))
                m["px"] = [nx, ny]
            else:
                for k in range(2):
                    m["pts"][k][0] = float(np.clip(m["pts"][k][0] + shift[0], 5.0, w - 5.0))
                    m["pts"][k][1] = float(np.clip(m["pts"][k][1] + shift[1], 5.0, h - 5.0))
            injected_outliers.append((pi, mi))

    return {"version": 1, "photos": photos_out}, injected_outliers


def _scrub_untaped(room: dict[str, Any]) -> dict[str, Any]:
    """Destroy all non-taped values so the solver cannot cheat from ground-truth starts."""
    scrubbed = copy.deepcopy(room)
    if scrubbed["ceiling"].get("source") != "taped":
        scrubbed["ceiling"] = {"value": 120.0, "source": "guessed"}
    for w in scrubbed["walls"]:
        if w["length"].get("source") != "taped":
            w["length"] = {"value": 110.0, "source": "guessed"}
    for o in scrubbed.get("openings", []):
        if o.get("source") != "taped":
            o["at"] = 10.0
            o["width"] = 20.0
            o["height"] = 20.0
            o["z"] = 10.0
            o["source"] = "guessed"
    for t in scrubbed.get("things", []):
        if t.get("source") != "taped":
            t["at"] = 10.0
            t["z"] = 5.0
            if t.get("part") == "outlet":  # flat: no photo shows its depth
                t["size"] = [4.0, t["size"][1], 4.0]
                t["taped"] = ["d"]
            else:
                t["size"] = [12.0, 12.0, 12.0]
            t["source"] = "guessed"
    return scrubbed


def _measure_room_errors(true_room: dict[str, Any], solved_room: dict[str, Any]) -> dict[str, float]:
    """Return absolute error in inches for every room length/dimension."""
    errs: dict[str, float] = {}
    errs["ceiling"] = abs(float(true_room["ceiling"]["value"]) - float(solved_room["ceiling"]["value"]))
    for tw, sw in zip(true_room["walls"], solved_room["walls"]):
        errs[f"wall.{tw['id']}"] = abs(float(tw["length"]["value"]) - float(sw["length"]["value"]))
    for to, so in zip(true_room.get("openings", []), solved_room.get("openings", [])):
        for k in ("at", "width", "height", "z"):
            errs[f"opening.{to['id']}.{k}"] = abs(float(to[k]) - float(so[k]))
    for tt, st in zip(true_room.get("things", []), solved_room.get("things", [])):
        errs[f"thing.{tt['id']}.at"] = abs(float(tt["at"]) - float(st["at"]))
        errs[f"thing.{tt['id']}.z"] = abs(float(tt["z"]) - float(st["z"]))
        for idx, ax in enumerate(("w", "d", "h")):
            errs[f"thing.{tt['id']}.{ax}"] = abs(float(tt["size"][idx]) - float(st["size"][idx]))
    return errs


def test_observations_validation_and_exif(tmp_path: Path) -> None:
    img_path = tmp_path / "photo.jpg"
    img = Image.new("RGB", (1500, 1125), (100, 100, 100))
    exif = Image.Exif()
    # 0xA405 = FocalLengthIn35mmFilm
    exif[0xA405] = 24
    img.save(img_path, exif=exif)

    obs = {
        "version": 1,
        "photos": [
            {
                "id": "p1",
                "file": "photo.jpg",
                "size": [1500, 1125],
                "marks": [
                    {
                        "kind": "point",
                        "ref": {"type": "corner", "wall": "back", "end": "start", "level": "floor"},
                        "px": [200, 300],
                        "weight": 1.0,
                    },
                    {
                        "kind": "line",
                        "ref": {"type": "wall_edge", "wall": "back", "edge": "floor"},
                        "pts": [[100, 300], [900, 300]],
                        "weight": 0.5,
                    },
                ],
            }
        ],
    }
    obs_path = tmp_path / "observations.json"
    obs_path.write_text(json.dumps(obs), encoding="utf-8")
    loaded = load_observations(obs_path)
    assert loaded["photos"][0]["focal_mm_eq"] == 24.0
    assert loaded["photos"][0]["focal_source"] == "exif"
    assert math.isclose(loaded["photos"][0]["focal_px"], 24.0 / 43.2666 * 1875.0, rel_tol=1e-4)

    # Missing weight fails validation
    bad = copy.deepcopy(obs)
    del bad["photos"][0]["marks"][0]["weight"]
    with pytest.raises(ValidationError):
        validate_observations(bad)

    # A size that is not the upright photo's fails validation (marks would sit on a squashed picture)
    bad_size = copy.deepcopy(obs)
    bad_size["photos"][0]["size"] = [1125, 1500]
    with pytest.raises(ValidationError, match="upright photo"):
        validate_observations(bad_size, base_dir=tmp_path)

    # Out-of-bounds pixel fails validation
    bad2 = copy.deepcopy(obs)
    bad2["photos"][0]["marks"][0]["px"] = [1600, 300]
    with pytest.raises(ValidationError):
        validate_observations(bad2)


def _example_cameras(n_photos: int) -> list[dict[str, Any]]:
    # Portrait phone photos [1125, 1500] at 26mm eq
    f_px = 26.0 / 43.2666 * 1875.0  # an iPhone 11: 3028 px on a 4032 x 3024 photo; the diagonal, not the width
    cams = [
        {"id": "p1", "eye": [78, 72, 54], "yaw": -142.0, "pitch": -10.0, "roll": 1.5, "focal_px": f_px * 1.02, "focal_mm_eq": 26.0, "size": [1125, 1500]},
        {"id": "p2", "eye": [18, 70, 50], "yaw": -42.0, "pitch": -8.0, "roll": -1.0, "focal_px": f_px * 0.98, "focal_mm_eq": 26.0, "size": [1125, 1500]},
        {"id": "p3", "eye": [20, 14, 52], "yaw": 44.0, "pitch": -8.0, "roll": 0.5, "focal_px": f_px * 1.01, "focal_mm_eq": 26.0, "size": [1125, 1500]},
        {"id": "p4", "eye": [76, 14, 48], "yaw": 134.0, "pitch": -6.0, "roll": -1.5, "focal_px": f_px * 0.99, "focal_mm_eq": 26.0, "size": [1125, 1500]},
        {"id": "p5", "eye": [82, 42, 56], "yaw": 175.0, "pitch": -10.0, "roll": 0.0, "focal_px": f_px, "focal_mm_eq": 26.0, "size": [1125, 1500]},
        {"id": "p6", "eye": [48, 12, 46], "yaw": 92.0, "pitch": -6.0, "roll": 1.0, "focal_px": f_px * 1.01, "focal_mm_eq": 26.0, "size": [1125, 1500]},
    ]
    return cams[:n_photos]


@pytest.mark.parametrize("n_photos", [4, 6])
def test_example_room_noisefree_and_noisy(tmp_path: Path, n_photos: int) -> None:
    true_room = json.loads(EXAMPLE_ROOM_PATH.read_text(encoding="utf-8"))
    seed_room = _scrub_untaped(true_room)
    cams = _example_cameras(n_photos)

    # 1) Noise-free: every length within 0.25"
    obs_clean, _ = _make_synthetic_observations(true_room, cams, noise_px=0.0, outlier_frac=0.0, seed=10 + n_photos)
    res_clean = solve_room(obs_clean, seed_room)
    merged_clean = merge_room(seed_room, res_clean)
    errs_clean = _measure_room_errors(true_room, merged_clean)
    max_clean = max(errs_clean.values())
    print(f"\n[example {n_photos} photos clean] max_err={max_clean:.4f}\" errors={errs_clean}")
    assert max_clean <= 0.25
    # Taped values never changed
    assert merged_clean["ceiling"] == true_room["ceiling"]
    assert merged_clean["walls"][0]["length"] == true_room["walls"][0]["length"]
    assert merged_clean["walls"][1]["length"]["source"] == "fitted"
    assert "pm" in merged_clean["walls"][1]["length"]

    # 2) 2 px noise + 5% wrong marks + proof check: every length within 1.0", outliers top worst_marks
    img_dir = tmp_path / "photos"
    obs_noisy, injected = _make_synthetic_observations(
        true_room, cams, img_dir=img_dir, noise_px=2.0, outlier_frac=0.05, seed=100 + n_photos
    )
    res_noisy = solve_room(obs_noisy, seed_room, base_dir=tmp_path)
    merged_noisy = merge_room(seed_room, res_noisy)
    errs_noisy = _measure_room_errors(true_room, merged_noisy)
    max_noisy = max(errs_noisy.values())
    print(f"[example {n_photos} photos 2px+5%outliers] max_err={max_noisy:.4f}\" errors={errs_noisy}")
    assert max_noisy <= 1.0

    proof_out = render_proof(obs_noisy, merged_noisy, tmp_path / "proof", base_dir=tmp_path)
    assert len(proof_out["proof_files"]) == n_photos
    for pf in proof_out["proof_files"]:
        assert Path(pf).is_file()
    worst = proof_out["worst_marks"]
    assert Path(proof_out["worst_marks_file"]).is_file()

    injected_keys = {(obs_noisy["photos"][pi]["id"], mi) for pi, mi in injected}
    top_n = {(w["photo"], w["mark_index"]) for w in worst[: len(injected_keys) + 2]}
    # Every injected wrong mark shows up near the top of worst_marks and is flagged red (within_4px == False)
    assert injected_keys.issubset(top_n)
    for w in worst:
        if (w["photo"], w["mark_index"]) in injected_keys:
            assert w["within_4px"] is False
            assert w["error_1500_px"] > 4.0


def test_l_shaped_room(tmp_path: Path) -> None:
    l_room = {
        "version": 1,
        "kind": "room",
        "name": "L room",
        "ceiling": {"value": 96, "source": "taped"},
        "walls": [
            {"id": "south", "length": {"value": 144, "source": "taped"}, "turn": 90},
            {"id": "east_lower", "length": {"value": 64, "source": "fitted"}, "turn": 90},
            {"id": "step_in", "length": {"value": 60, "source": "fitted"}, "turn": -90},
            {"id": "east_upper", "length": {"value": 60, "source": "fitted"}, "turn": 90},
            {"id": "north", "length": {"value": 84, "source": "fitted"}, "turn": 90},
            {"id": "west", "length": {"value": 124, "source": "fitted"}, "turn": 90},
        ],
        "openings": [
            {"id": "door", "kind": "door", "wall": "north", "at": 24, "width": 32, "height": 80, "z": 0, "source": "fitted"},
            {"id": "win", "kind": "window", "wall": "east_lower", "at": 16, "width": 32, "height": 36, "z": 42, "source": "fitted"},
        ],
        "things": [
            {"id": "cab", "part": "cabinet", "wall": "south", "at": 18, "z": 0, "size": [36, 22, 34], "source": "fitted"},
        ],
        "photos": [],
    }
    f_px = 26.0 / 43.2666 * 1875.0  # an iPhone 11: 3028 px on a 4032 x 3024 photo; the diagonal, not the width
    cams = [
        {"id": "l1", "eye": [18, 108, 54], "yaw": -45.0, "pitch": -8.0, "roll": 1.0, "focal_px": f_px, "size": [1125, 1500]},
        {"id": "l2", "eye": [126, 16, 52], "yaw": 135.0, "pitch": -8.0, "roll": -1.0, "focal_px": f_px * 1.02, "size": [1125, 1500]},
        {"id": "l3", "eye": [18, 16, 56], "yaw": 48.0, "pitch": -8.0, "roll": 0.5, "focal_px": f_px * 0.98, "size": [1125, 1500]},
        {"id": "l4", "eye": [72, 102, 48], "yaw": -125.0, "pitch": -6.0, "roll": -0.5, "focal_px": f_px * 1.01, "size": [1125, 1500]},
        {"id": "l5", "eye": [124, 48, 56], "yaw": 170.0, "pitch": -8.0, "roll": 0.0, "focal_px": f_px, "size": [1125, 1500]},
    ]
    seed_room = _scrub_untaped(l_room)

    obs_clean, _ = _make_synthetic_observations(l_room, cams, noise_px=0.0, outlier_frac=0.0, seed=7)
    res_clean = solve_room(obs_clean, seed_room)
    merged_clean = merge_room(seed_room, res_clean)
    errs_clean = _measure_room_errors(l_room, merged_clean)
    print(f"\n[L-room clean] max_err={max(errs_clean.values()):.4f}\" errors={errs_clean}")
    assert max(errs_clean.values()) <= 0.25

    obs_noisy, _ = _make_synthetic_observations(l_room, cams, noise_px=2.0, outlier_frac=0.05, seed=77)
    res_noisy = solve_room(obs_noisy, seed_room)
    merged_noisy = merge_room(seed_room, res_noisy)
    errs_noisy = _measure_room_errors(l_room, merged_noisy)
    print(f"[L-room 2px+5%outliers] max_err={max(errs_noisy.values()):.4f}\" errors={errs_noisy}")
    assert max(errs_noisy.values()) <= 1.0


def test_refusals() -> None:
    true_room = json.loads(EXAMPLE_ROOM_PATH.read_text(encoding="utf-8"))
    cams = _example_cameras(4)

    # 1) Refusal: unknown scale (no taped length)
    no_scale_room = copy.deepcopy(true_room)
    no_scale_room["ceiling"]["source"] = "fitted"
    no_scale_room["walls"][0]["length"]["source"] = "fitted"
    obs_no_tape, _ = _make_synthetic_observations(no_scale_room, cams, seed=3)
    with pytest.raises(RefusalError, match="(?i)scale"):
        solve_room(obs_no_tape, _scrub_untaped(no_scale_room))

    # 2) Refusal: photo cannot be placed (too few marks / impossible marks)
    obs_bad_photo, _ = _make_synthetic_observations(true_room, cams, seed=4)
    obs_bad_photo["photos"][2]["marks"] = obs_bad_photo["photos"][2]["marks"][:1]
    with pytest.raises(RefusalError, match="cannot be placed"):
        solve_room(obs_bad_photo, _scrub_untaped(true_room))

    obs_garbled, _ = _make_synthetic_observations(true_room, cams, seed=5)
    gw, gh = obs_garbled["photos"][1]["size"]
    for m in obs_garbled["photos"][1]["marks"]:
        if m["kind"] == "point":
            m["px"] = [float((m["px"][0] * 3.7 + 500) % (gw - 20)), float((m["px"][1] * 2.3 + 400) % (gh - 20))]
        elif m["kind"] == "line":
            m["pts"] = [[100.0, 100.0], [float(gw - 100), float(gh - 100)]]
    with pytest.raises(RefusalError, match="cannot be placed"):
        solve_room(obs_garbled, _scrub_untaped(true_room))

    # Taped walls that cannot close (96 typed as 69)
    typo = copy.deepcopy(true_room)
    typo["walls"][2]["length"] = {"value": 69, "source": "taped"}
    with pytest.raises(RefusalError, match="do not close"):
        solve_room(_make_synthetic_observations(true_room, cams, seed=8)[0], _scrub_untaped(typo))

    # 3) A window that no photo shows keeps its guess and says so; the rest is still found
    obs_unobs_win, _ = _make_synthetic_observations(true_room, cams, seed=6)
    for ph in obs_unobs_win["photos"]:
        ph["marks"] = [m for m in ph["marks"] if m["ref"].get("id") != "window"]
    scrubbed = _scrub_untaped(true_room)
    got = solve_room(obs_unobs_win, scrubbed)
    win = next(o for o in got.openings if o["id"] == "window")
    seed = next(o for o in scrubbed["openings"] if o["id"] == "window")
    assert (win["source"], win["guessed"], win["pm"]) == ("guessed", ["at", "width", "height", "z"], {})
    assert all(abs(win[k] - seed[k]) < 0.05 for k in ("at", "width", "height", "z"))
    door = next(o for o in got.openings if o["id"] == "door")
    assert door["source"] in ("fitted", "taped") and not door["guessed"]

    # A wall that no photo ties to the taped one is still refused
    obs_open = copy.deepcopy(obs_unobs_win)
    free = copy.deepcopy(scrubbed)
    for w in free["walls"]:
        w["length"] = {"value": 110.0, "source": "guessed"}
    free["ceiling"] = {"value": float(true_room["ceiling"]["value"]), "source": "taped"}
    first = free["walls"][0]["id"]
    for ph in obs_open["photos"]:
        ph["marks"] = [m for m in ph["marks"] if m["ref"].get("wall") == first and m["ref"].get("end") != "end"
                       and m["ref"].get("edge") != "end"]
    with pytest.raises(RefusalError):
        solve_room(obs_open, free)


def test_partial_taped_merge_and_cli(tmp_path: Path) -> None:
    true_room = json.loads(EXAMPLE_ROOM_PATH.read_text(encoding="utf-8"))
    seed_room = _scrub_untaped(true_room)
    # Mark door.width as specifically taped (with exact taped value 30) while other door fields are fitted
    seed_room["openings"][0]["width"] = 30.0
    seed_room["openings"][0]["taped"] = ["width"]

    cams = _example_cameras(4)
    img_dir = tmp_path / "photos"
    obs_clean, _ = _make_synthetic_observations(true_room, cams, img_dir=img_dir, noise_px=0.0, outlier_frac=0.0, seed=11)
    obs_path = tmp_path / "observations.json"
    room_path = tmp_path / "seed_room.json"
    out_room = tmp_path / "room.json"
    proof_dir = tmp_path / "proof"
    proof_dir.mkdir(parents=True, exist_ok=True)
    stale_jpg = proof_dir / "deleted_photo.jpg"
    stale_jpg.write_bytes(b"stale")
    keep_txt = proof_dir / "keep.txt"
    keep_txt.write_text("keep", encoding="utf-8")
    obs_path.write_text(json.dumps(obs_clean), encoding="utf-8")
    room_path.write_text(json.dumps(seed_room), encoding="utf-8")

    from .solve import main as cli_main

    rc = cli_main([str(obs_path), "--room", str(room_path), "--out-room", str(out_room), "--proof-dir", str(proof_dir)])
    assert rc == 0
    assert not stale_jpg.exists()
    assert keep_txt.is_file()
    merged = json.loads(out_room.read_text(encoding="utf-8"))
    assert merged["openings"][0]["width"] == 30.0
    assert "width" not in merged["openings"][0]["pm"]
    assert merged["openings"][0]["taped"] == ["width"]  # still known as taped when the room is solved again
    assert merged["openings"][0]["source"] == "fitted"
    assert len(merged["photos"]) == 4
    assert (proof_dir / "worst_marks.json").is_file()


def test_solve_free_standing_thing_with_off(tmp_path: Path) -> None:
    true_room = json.loads(EXAMPLE_ROOM_PATH.read_text(encoding="utf-8"))
    true_room["things"] = [
        {"id": "island1", "part": "island", "wall": "front", "at": 24, "off": 24, "z": 0, "size": [48, 24, 36], "source": "fitted"},
    ]
    cams = _example_cameras(4)
    obs, _ = _make_synthetic_observations(true_room, cams, noise_px=0.25, outlier_frac=0.0, seed=19)
    scrubbed = _scrub_untaped(true_room)
    result = solve_room(obs, scrubbed)
    merged = merge_room(scrubbed, result)

    solved_island = merged["things"][0]
    assert solved_island["off"] == 24
    assert abs(solved_island["at"] - 24.0) < 0.25
    assert abs(solved_island["z"] - 0.0) < 0.25
    for idx, want in enumerate((48.0, 24.0, 36.0)):
        assert abs(solved_island["size"][idx] - want) < 0.25

    proof = render_proof(obs, merged, tmp_path / "proof")
    island_errs = [m["error_1500_px"] for m in proof["worst_marks"] if m["ref"].get("id") == "island1"]
    assert island_errs and max(island_errs) < 2.0

    # When off > 0 and "off" is NOT in taped, confirming the other 5 axes does NOT promote source to "taped"
    part_taped = copy.deepcopy(true_room)
    part_taped["things"][0]["taped"] = ["at", "w", "d", "h"]
    res_no_off = solve_room(obs, part_taped)
    assert res_no_off.things[0]["source"] == "fitted"
    # When "off" IS in taped, taped off is kept and source can become "taped"
    part_taped["things"][0]["taped"].append("off")
    merged_taped = merge_room(part_taped, solve_room(obs, part_taped))
    assert merged_taped["things"][0]["off"] == 24
    assert "off" in merged_taped["things"][0]["taped"]
    assert merged_taped["things"][0]["source"] == "taped"
