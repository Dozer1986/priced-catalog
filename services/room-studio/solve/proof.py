"""Proof image renderer: draws solved wireframe, labels, green/red marks, and worst marks list."""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageOps

from .geom import (
    camera_rotation_matrix,
    project_point,
    project_segment,
    room_feature_lookup,
    wall_directions,
    wall_point_3d,
)
from .observations import validate_observations

COLOR_MODEL = (56, 189, 248)  # cyan wireframe
COLOR_OPENING = (250, 204, 21)  # yellow opening edges
COLOR_THING = (192, 132, 252)  # purple thing edges
COLOR_LABEL = (255, 255, 255)
COLOR_GREEN = (34, 197, 94)
COLOR_RED = (239, 68, 68)


def _room_lookup_from_merged(room: dict[str, Any]) -> tuple[dict[str, Any], np.ndarray, np.ndarray, dict[str, int], dict[str, Any], dict[str, Any]]:
    ceil_raw = room["ceiling"]
    ceiling_h = float(ceil_raw["value"] if isinstance(ceil_raw, dict) else ceil_raw)
    walls = room["walls"]
    turns = [float(w.get("turn", 90.0)) for w in walls]
    lengths = np.array(
        [float(w["length"]["value"] if isinstance(w["length"], dict) else w["length"]) for w in walls],
        dtype=float,
    )
    dirs, normals = wall_directions(turns)
    wid_idx = {w["id"]: i for i, w in enumerate(walls)}
    openings = {
        o["id"]: {
            "wall": o["wall"],
            "at": float(o["at"]["value"] if isinstance(o["at"], dict) else o["at"]),
            "width": float(o["width"]["value"] if isinstance(o["width"], dict) else o["width"]),
            "height": float(o["height"]["value"] if isinstance(o["height"], dict) else o["height"]),
            "z": float(o["z"]["value"] if isinstance(o["z"], dict) else o["z"]),
        }
        for o in room.get("openings", [])
    }
    things = {}
    for t in room.get("things", []):
        sz = t["size"]
        things[t["id"]] = {
            "wall": t["wall"],
            "at": float(t["at"]["value"] if isinstance(t["at"], dict) else t["at"]),
            "z": float(t["z"]["value"] if isinstance(t["z"], dict) else t["z"]),
            "size": [float(s["value"] if isinstance(s, dict) else s) for s in sz],
        }
    lk = room_feature_lookup(ceiling_h, lengths, dirs, normals, wid_idx, openings, things)
    return lk, dirs, normals, wid_idx, openings, things


def _draw_segment(
    draw: ImageDraw.ImageDraw,
    pa: np.ndarray,
    pb: np.ndarray,
    cam_pos: np.ndarray,
    r_w2c: np.ndarray,
    focal_px: float,
    width: int,
    height: int,
    color: tuple[int, int, int],
    line_w: int,
) -> tuple[np.ndarray, np.ndarray] | None:
    seg = project_segment(pa, pb, cam_pos, r_w2c, focal_px, width, height, z_near=1.0)
    if seg is None:
        return None
    ua, ub = seg
    draw.line([(float(ua[0]), float(ua[1])), (float(ub[0]), float(ub[1]))], fill=color, width=line_w)
    return ua, ub


def _mark_error_1500(
    mark: dict[str, Any],
    lookup: dict[str, Any],
    cam_pos: np.ndarray,
    r_w2c: np.ndarray,
    focal_px: float,
    width: int,
    height: int,
) -> tuple[float, float, list[np.ndarray]]:
    """Return (error_raw_px, error_1500_px, projected_pts_for_overlay)."""
    ref = mark["ref"]
    kind = mark["kind"]
    if kind == "point":
        pt3d = lookup["get_point"](ref)
        uv, zc = project_point(pt3d, cam_pos, r_w2c, focal_px, width, height)
        obs_xy = np.array(mark["px"], dtype=float)
        err = float(np.linalg.norm(uv - obs_xy)) if zc > 1.0 else 999.0
        return err, err * (1500.0 / width), [uv] if zc > 1.0 else []
    if kind == "line":
        pa, pb = lookup["get_segment"](ref)
        seg = project_segment(pa, pb, cam_pos, r_w2c, focal_px, width, height, z_near=1.0)
        q1 = np.array(mark["pts"][0], dtype=float)
        q2 = np.array(mark["pts"][1], dtype=float)
        if seg is None:
            return 999.0, 999.0 * (1500.0 / width), []
        ua, ub = seg
        dv = ub - ua
        norm = math.hypot(float(dv[0]), float(dv[1]))
        if norm < 1e-6:
            err = max(float(np.linalg.norm(q1 - ua)), float(np.linalg.norm(q2 - ua)))
        else:
            n = np.array([-dv[1] / norm, dv[0] / norm], dtype=float)
            err = max(abs(float(np.dot(q1 - ua, n))), abs(float(np.dot(q2 - ua, n))))
        return err, err * (1500.0 / width), [ua, ub]
    pts3d = lookup["get_outlet_corners"](ref)
    errs: list[float] = []
    projs: list[np.ndarray] = []
    for pt3d, obs_xy in zip(pts3d, mark["pts"]):
        uv, zc = project_point(pt3d, cam_pos, r_w2c, focal_px, width, height)
        errs.append(float(np.linalg.norm(uv - np.array(obs_xy, dtype=float))) if zc > 1.0 else 999.0)
        if zc > 1.0:
            projs.append(uv)
    err = float(np.mean(errs))
    return err, err * (1500.0 / width), projs


def _ref_label(ref: dict[str, Any]) -> str:
    rt = ref["type"]
    if rt == "corner":
        return f"{ref['wall']}.{ref['end']}.{ref['level']}"
    if rt == "wall_edge":
        return f"{ref['wall']}.{ref['edge']}"
    if rt == "opening_corner":
        return f"{ref['id']}.{ref['corner']}"
    if rt == "opening_edge":
        return f"{ref['id']}.{ref['edge']}"
    if rt == "thing_corner":
        return f"{ref['id']}.{ref['corner']}"
    return f"{ref['id']}.outline"


def render_proof(
    observations: dict[str, Any] | str | Path,
    room: dict[str, Any] | str | Path,
    out_dir: str | Path,
    base_dir: Path | None = None,
) -> dict[str, Any]:
    """Draw solved wireframe + green/red marks on each photo and write worst_marks.json."""
    if isinstance(observations, (str, Path)):
        p = Path(observations)
        base_dir = base_dir or p.parent
        obs = validate_observations(json.loads(p.read_text(encoding="utf-8")), base_dir=base_dir)
    else:
        obs = validate_observations(observations, base_dir=base_dir)

    if isinstance(room, (str, Path)):
        room_dict = json.loads(Path(room).read_text(encoding="utf-8"))
    else:
        room_dict = room

    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)

    lookup, dirs, normals, wid_idx, openings, things = _room_lookup_from_merged(room_dict)
    ceil_raw = room_dict["ceiling"]
    ceiling_h = float(ceil_raw["value"] if isinstance(ceil_raw, dict) else ceil_raw)
    corners = lookup["corners"]
    n_walls = len(corners)

    cams_by_id = {c["id"]: c for c in room_dict.get("photos", [])}
    worst_marks: list[dict[str, Any]] = []
    proof_files: list[str] = []

    for idx, photo in enumerate(obs["photos"]):
        pid = photo["id"]
        cam = cams_by_id.get(pid) or room_dict["photos"][idx]
        width, height = photo["size"]
        cam_pos = np.array(cam["eye"], dtype=float)
        r_w2c = camera_rotation_matrix(
            math.radians(float(cam["yaw"])),
            math.radians(float(cam["pitch"])),
            math.radians(float(cam["roll"])),
        )
        focal_px = float(cam["focal_px"])

        img_file = Path(photo["file"])
        if base_dir is not None and not img_file.is_absolute():
            img_file = base_dir / img_file
        if img_file.is_file():
            with Image.open(img_file) as im:
                img = ImageOps.exif_transpose(im).convert("RGB")
                if img.size != (width, height):
                    img = img.resize((width, height))
        else:
            img = Image.new("RGB", (width, height), (28, 32, 38))

        draw = ImageDraw.Draw(img)
        lw = max(2, round(width / 500.0))
        rad = max(5, round(width / 220.0))

        # Draw wall wireframe + wall names
        for wi, wobj in enumerate(room_dict["walls"]):
            wj = (wi + 1) % n_walls
            ci, cj = corners[wi], corners[wj]
            f0 = np.array([ci[0], ci[1], 0.0])
            f1 = np.array([cj[0], cj[1], 0.0])
            c0 = np.array([ci[0], ci[1], ceiling_h])
            c1 = np.array([cj[0], cj[1], ceiling_h])
            _draw_segment(draw, f0, f1, cam_pos, r_w2c, focal_px, width, height, COLOR_MODEL, lw)
            _draw_segment(draw, c0, c1, cam_pos, r_w2c, focal_px, width, height, COLOR_MODEL, lw)
            _draw_segment(draw, f0, c0, cam_pos, r_w2c, focal_px, width, height, COLOR_MODEL, lw)
            mid3d = np.array([0.5 * (ci[0] + cj[0]), 0.5 * (ci[1] + cj[1]), 0.5 * ceiling_h])
            muv, mzc = project_point(mid3d, cam_pos, r_w2c, focal_px, width, height)
            if mzc > 1.0 and 0 <= muv[0] <= width and 0 <= muv[1] <= height:
                draw.text((float(muv[0]), float(muv[1])), wobj["id"], fill=COLOR_LABEL)

        # Draw openings + names
        for oid, op in openings.items():
            wi = wid_idx[op["wall"]]
            at, ow, oh, oz = op["at"], op["width"], op["height"], op["z"]
            p00 = wall_point_3d(wi, at, 0.0, oz, corners, dirs, normals)
            p10 = wall_point_3d(wi, at + ow, 0.0, oz, corners, dirs, normals)
            p11 = wall_point_3d(wi, at + ow, 0.0, oz + oh, corners, dirs, normals)
            p01 = wall_point_3d(wi, at, 0.0, oz + oh, corners, dirs, normals)
            for a, b in ((p00, p10), (p10, p11), (p11, p01), (p01, p00)):
                _draw_segment(draw, a, b, cam_pos, r_w2c, focal_px, width, height, COLOR_OPENING, lw)
            ouv, ozc = project_point(0.5 * (p00 + p11), cam_pos, r_w2c, focal_px, width, height)
            if ozc > 1.0 and 0 <= ouv[0] <= width and 0 <= ouv[1] <= height:
                draw.text((float(ouv[0]), float(ouv[1])), oid, fill=COLOR_OPENING)

        # Draw things + names
        for tid, th in things.items():
            wi = wid_idx[th["wall"]]
            at, tz = th["at"], th["z"]
            sw, sd, sh = th["size"]
            # 8 corners: idx = u*4 + v*2 + z
            pts8 = [
                wall_point_3d(wi, at + (sw if u else 0.0), sd if v else 0.0, tz + (sh if z else 0.0), corners, dirs, normals)
                for u in (0, 1)
                for v in (0, 1)
                for z in (0, 1)
            ]
            edges = [
                (0, 1), (2, 3), (4, 5), (6, 7),
                (0, 2), (1, 3), (4, 6), (5, 7),
                (0, 4), (1, 5), (2, 6), (3, 7),
            ]
            for ea, eb in edges:
                _draw_segment(draw, pts8[ea], pts8[eb], cam_pos, r_w2c, focal_px, width, height, COLOR_THING, max(1, lw - 1))
            tuv, tzc = project_point(0.5 * (pts8[0] + pts8[7]), cam_pos, r_w2c, focal_px, width, height)
            if tzc > 1.0 and 0 <= tuv[0] <= width and 0 <= tuv[1] <= height:
                draw.text((float(tuv[0]), float(tuv[1])), tid, fill=COLOR_THING)

        # Draw observed marks colored green (<= 4 px at 1500px width) or red (> 4 px)
        for mi, m in enumerate(photo["marks"]):
            err_px, err_1500, projs = _mark_error_1500(m, lookup, cam_pos, r_w2c, focal_px, width, height)
            within = err_1500 <= 4.0
            col = COLOR_GREEN if within else COLOR_RED
            lbl = _ref_label(m["ref"])
            if m["kind"] == "point":
                x, y = m["px"]
                draw.ellipse([x - rad, y - rad, x + rad, y + rad], outline=col, width=lw + 1)
                if not within and projs:
                    draw.line([(x, y), (float(projs[0][0]), float(projs[0][1]))], fill=col, width=lw)
                draw.text((x + rad + 2, y - rad), lbl, fill=col)
            elif m["kind"] == "line":
                p1, p2 = m["pts"]
                draw.line([(p1[0], p1[1]), (p2[0], p2[1])], fill=col, width=lw + 2)
                draw.text((0.5 * (p1[0] + p2[0]), 0.5 * (p1[1] + p2[1])), lbl, fill=col)
            else:
                pts = m["pts"]
                for k in range(4):
                    a, b = pts[k], pts[(k + 1) % 4]
                    draw.line([(a[0], a[1]), (b[0], b[1])], fill=col, width=lw + 1)
                draw.text((pts[0][0], pts[0][1] - 12), lbl, fill=col)

            worst_marks.append(
                {
                    "photo": pid,
                    "mark_index": mi,
                    "kind": m["kind"],
                    "ref": m["ref"],
                    "weight": m["weight"],
                    "error_px": round(err_px, 3),
                    "error_1500_px": round(err_1500, 3),
                    "within_4px": within,
                }
            )

        out_img = out_path / f"{Path(photo['file']).stem}.jpg"
        img.save(out_img, quality=92)
        proof_files.append(str(out_img))

    worst_marks.sort(key=lambda item: item["error_1500_px"], reverse=True)
    worst_path = out_path / "worst_marks.json"
    worst_path.write_text(json.dumps(worst_marks, indent=2) + "\n", encoding="utf-8")
    return {"proof_files": proof_files, "worst_marks": worst_marks, "worst_marks_file": str(worst_path)}
