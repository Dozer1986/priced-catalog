"""Bundle adjustment solver for Room Studio."""

from __future__ import annotations

import argparse
import copy
import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from scipy.optimize import least_squares

from .geom import (
    WallClosure,
    build_wall_closure,
    camera_rotation_matrix,
    project_point,
    project_segment,
    room_feature_lookup,
    rotation_matrix_to_euler,
    wall_corners_2d,
    wall_point_3d,
)
from .observations import (
    OUTLET_SIZE,
    ValidationError,
    focal_px_to_mm_eq,
    load_observations,
    validate_observations,
)

CAM_Z_MIN = 40.0
CAM_Z_MAX = 75.0
FOCAL_FIT_FRAC = 0.05
STD_1PX_REFUSAL_IN = 6.0
MAX_MEDIAN_ERR_1500 = 25.0


class RefusalError(RuntimeError):
    """Raised when scale is unknown, a photo cannot be placed, or a parameter is undetermined."""


@dataclass
class SolveResult:
    """Outputs of bundle adjustment."""

    ceiling: dict[str, Any]
    walls: list[dict[str, Any]]
    openings: list[dict[str, Any]]
    things: list[dict[str, Any]]
    cameras: list[dict[str, Any]]
    mark_errors: list[dict[str, Any]]
    residual_scale_px: float


def _is_taped_scalar(val: Any) -> tuple[bool, float | None]:
    if isinstance(val, dict) and val.get("source") == "taped":
        return True, float(val["value"])
    return False, None


def _parse_room_spec(room: dict[str, Any], obs: dict[str, Any]) -> dict[str, Any]:
    """Extract fixed taped fields and parameter layout from room + observations."""
    ceil_raw = room.get("ceiling", {})
    ceil_taped, ceil_val = _is_taped_scalar(ceil_raw)

    walls_raw = room.get("walls", [])
    if len(walls_raw) < 3:
        raise ValidationError("room must have at least 3 walls")
    wall_ids = [w["id"] for w in walls_raw]
    wall_id_to_idx = {wid: i for i, wid in enumerate(wall_ids)}
    turns = [float(w.get("turn", 90.0)) for w in walls_raw]

    taped_walls: dict[int, float] = {}
    for i, w in enumerate(walls_raw):
        is_t, val = _is_taped_scalar(w.get("length"))
        if is_t and val is not None:
            taped_walls[i] = val

    closure = build_wall_closure(turns, taped_walls)

    # Identify outlets from part name or outlet_outline marks
    outlet_ids: set[str] = set()
    for p in obs["photos"]:
        for m in p["marks"]:
            if m["ref"]["type"] == "outlet_outline":
                outlet_ids.add(m["ref"]["id"])

    openings_spec: list[dict[str, Any]] = []
    for o in room.get("openings", []):
        all_taped = o.get("source") == "taped"
        taped_fields = set(o.get("taped", []))
        fields: dict[str, tuple[bool, float | None]] = {}
        for k in ("at", "width", "height", "z"):
            raw = o.get(k)
            is_t, val = _is_taped_scalar(raw)
            if all_taped or k in taped_fields:
                is_t = True
                val = float(raw["value"] if isinstance(raw, dict) else raw)
            fields[k] = (is_t, val)
        openings_spec.append(
            {
                "id": o["id"],
                "kind": o.get("kind", "opening"),
                "wall": o["wall"],
                "fields": fields,
            }
        )

    things_spec: list[dict[str, Any]] = []
    for t in room.get("things", []):
        tid = t["id"]
        is_outlet = t.get("part") == "outlet" or tid in outlet_ids
        all_taped = t.get("source") == "taped"
        taped_fields = set(t.get("taped", []))
        fields = {}
        for k in ("at", "z"):
            raw = t.get(k)
            is_t, val = _is_taped_scalar(raw)
            if all_taped or k in taped_fields:
                is_t = True
                val = float(raw["value"] if isinstance(raw, dict) else raw)
            fields[k] = (is_t, val)
        raw_size = t.get("size", list(OUTLET_SIZE) if is_outlet else [24.0, 24.0, 34.0])
        if is_outlet:
            depth = float(raw_size[1]) if len(raw_size) >= 2 else OUTLET_SIZE[1]
            size_vals = [OUTLET_SIZE[0], depth, OUTLET_SIZE[2]]
            for idx_s, sk in enumerate(("w", "d", "h")):
                fields[sk] = (True, size_vals[idx_s])
        else:
            for idx_s, sk in enumerate(("w", "d", "h")):
                raw = raw_size[idx_s]
                is_t, val = _is_taped_scalar(raw)
                if all_taped or sk in taped_fields or "size" in taped_fields:
                    is_t = True
                    val = float(raw["value"] if isinstance(raw, dict) else raw)
                fields[sk] = (is_t, val)
        things_spec.append(
            {
                "id": tid,
                "part": t.get("part", ""),
                "wall": t["wall"],
                "is_outlet": is_outlet,
                "fields": fields,
            }
        )

    return {
        "ceil_taped": ceil_taped,
        "ceil_val": ceil_val,
        "wall_ids": wall_ids,
        "wall_id_to_idx": wall_id_to_idx,
        "turns": turns,
        "taped_walls": taped_walls,
        "closure": closure,
        "openings": openings_spec,
        "things": things_spec,
    }


def _check_scale_known(spec: dict[str, Any], obs: dict[str, Any]) -> None:
    if spec["ceil_taped"] and (spec["ceil_val"] or 0.0) > 0:
        return
    if any(v > 0 for v in spec["taped_walls"].values()):
        return
    for op in spec["openings"]:
        for is_t, val in op["fields"].values():
            if is_t and (val or 0.0) > 0:
                return
    outlet_obs_counts: dict[str, int] = {}
    for p in obs["photos"]:
        for m in p["marks"]:
            rt = m["ref"]["type"]
            if rt == "outlet_outline":
                return
            if rt == "thing_corner":
                tid = m["ref"]["id"]
                outlet_obs_counts[tid] = outlet_obs_counts.get(tid, 0) + 1
    for th in spec["things"]:
        for is_t, val in th["fields"].values():
            if is_t and not th["is_outlet"] and (val or 0.0) > 0:
                return
        if th["is_outlet"] and outlet_obs_counts.get(th["id"], 0) >= 2:
            return
    raise RefusalError(
        "Scale is unknown: provide at least one taped length or observe a known-size outlet plate."
    )


def _mark_wall_id(
    ref: dict[str, Any],
    openings_by_id: dict[str, dict[str, Any]],
    things_by_id: dict[str, dict[str, Any]],
) -> str:
    rt = ref["type"]
    if rt in ("corner", "wall_edge"):
        return ref["wall"]
    if rt in ("opening_corner", "opening_edge"):
        return openings_by_id[ref["id"]]["wall"]
    return things_by_id[ref["id"]]["wall"]


def _photo_constraint_count(photo: dict[str, Any]) -> int:
    total = 0
    for m in photo["marks"]:
        total += 8 if m["kind"] == "outline" else 2
    return total


def _mark_residuals(
    marks: list[dict[str, Any]],
    lookup: dict[str, Any],
    cam_pos: np.ndarray,
    r_w2c: np.ndarray,
    focal_px: float,
    width: int,
    height: int,
    scale_1500: float,
) -> tuple[list[float], list[float]]:
    """Return (weighted_1500_residuals, per_mark_raw_px_errors)."""
    res_list: list[float] = []
    raw_errs: list[float] = []
    cx, cy = width * 0.5, height * 0.5

    def _proj_smooth(pt3d: np.ndarray) -> tuple[np.ndarray, float]:
        pc = r_w2c @ (pt3d - cam_pos)
        z = float(pc[2])
        if z >= 1.0:
            return np.array([cx + focal_px * pc[0] / z, cy + focal_px * pc[1] / z]), 0.0
        # Smoothly penalize points behind camera so least_squares pushes Z_cam > 1
        u = cx + focal_px * pc[0]
        v = cy + focal_px * pc[1]
        pen = (1.0 - z) * 40.0
        return np.array([u, v]), pen

    for m in marks:
        w = math.sqrt(m["weight"]) * scale_1500
        kind = m["kind"]
        ref = m["ref"]
        if kind == "point":
            pt3d = lookup["get_point"](ref)
            uv, pen = _proj_smooth(pt3d)
            obs_xy = np.array(m["px"], dtype=float)
            diff = uv - obs_xy
            err_px = float(np.linalg.norm(diff)) + pen
            raw_errs.append(err_px)
            res_list.extend([float(diff[0]) * w + pen * w, float(diff[1]) * w + pen * w])
        elif kind == "line":
            pa, pb = lookup["get_segment"](ref)
            seg = project_segment(pa, pb, cam_pos, r_w2c, focal_px, width, height, z_near=1.0)
            q1 = np.array(m["pts"][0], dtype=float)
            q2 = np.array(m["pts"][1], dtype=float)
            if seg is None:
                # Both endpoints behind camera
                uva, pena = _proj_smooth(pa)
                uvb, penb = _proj_smooth(pb)
                d1 = float(np.linalg.norm(uva - q1)) + pena
                d2 = float(np.linalg.norm(uvb - q2)) + penb
                raw_errs.append(max(d1, d2))
                res_list.extend([d1 * w, d2 * w])
            else:
                ua, ub = seg
                dv = ub - ua
                norm = math.hypot(float(dv[0]), float(dv[1]))
                if norm < 1e-6:
                    d1 = float(np.linalg.norm(q1 - ua))
                    d2 = float(np.linalg.norm(q2 - ua))
                else:
                    n = np.array([-dv[1] / norm, dv[0] / norm], dtype=float)
                    d1 = float(np.dot(q1 - ua, n))
                    d2 = float(np.dot(q2 - ua, n))
                raw_errs.append(max(abs(d1), abs(d2)))
                res_list.extend([d1 * w, d2 * w])
        else:  # outline
            pts3d = lookup["get_outlet_corners"](ref)
            obs_pts = m["pts"]
            corner_errs = []
            for pt3d, obs_xy in zip(pts3d, obs_pts):
                uv, pen = _proj_smooth(pt3d)
                diff = uv - np.array(obs_xy, dtype=float)
                corner_errs.append(float(np.linalg.norm(diff)) + pen)
                res_list.extend([float(diff[0]) * w + pen * w, float(diff[1]) * w + pen * w])
            raw_errs.append(float(np.mean(corner_errs)))

    return res_list, raw_errs


def _vanishing_point_from_lines(lines: list[tuple[np.ndarray, np.ndarray]]) -> np.ndarray | None:
    """Estimate homogeneous vanishing point from 2D line segments using pairwise consensus."""
    if len(lines) < 2:
        return None
    l_eqs: list[np.ndarray] = []
    for p1, p2 in lines:
        h1 = np.array([p1[0], p1[1], 1.0])
        h2 = np.array([p2[0], p2[1], 1.0])
        line = np.cross(h1, h2)
        n = math.hypot(float(line[0]), float(line[1]))
        if n > 1e-9:
            l_eqs.append(line / n)
    if len(l_eqs) < 2:
        return None
    if len(l_eqs) == 2:
        vp = np.cross(l_eqs[0], l_eqs[1])
        vn = np.linalg.norm(vp)
        return vp / vn if vn > 1e-9 else None

    best_vp = None
    best_score = float("inf")
    for i in range(len(l_eqs)):
        for j in range(i + 1, len(l_eqs)):
            cand = np.cross(l_eqs[i], l_eqs[j])
            cn = np.linalg.norm(cand)
            if cn < 1e-9:
                continue
            cand = cand / cn
            dists = sorted(abs(float(np.dot(le, cand))) for le in l_eqs)
            score = dists[len(dists) // 2]
            if score < best_score:
                best_score = score
                best_vp = cand
    return best_vp


def _candidate_rotations_for_photo(
    photo: dict[str, Any],
    spec: dict[str, Any],
    dirs: np.ndarray,
    normals: np.ndarray,
    openings_by_id: dict[str, dict[str, Any]],
    things_by_id: dict[str, dict[str, Any]],
) -> list[tuple[float, float, float]]:
    """Generate candidate (yaw, pitch, roll) from vanishing lines and visible walls."""
    width, height = photo["size"]
    f0 = photo["focal_px"]
    cx, cy = width * 0.5, height * 0.5
    k_inv = np.array([[1.0 / f0, 0.0, -cx / f0], [0.0, 1.0 / f0, -cy / f0], [0.0, 0.0, 1.0]])

    wall_counts: dict[int, int] = {}
    dir_groups: dict[str, tuple[np.ndarray, list[tuple[np.ndarray, np.ndarray]]]] = {}

    def _add_dir_line(key: str, d3: np.ndarray, p1: np.ndarray, p2: np.ndarray) -> None:
        if key not in dir_groups:
            dir_groups[key] = (d3 / np.linalg.norm(d3), [])
        dir_groups[key][1].append((p1, p2))

    for m in photo["marks"]:
        wid = _mark_wall_id(m["ref"], openings_by_id, things_by_id)
        wi = spec["wall_id_to_idx"][wid]
        wall_counts[wi] = wall_counts.get(wi, 0) + 1
        rt = m["ref"]["type"]
        if m["kind"] == "line":
            p1 = np.array(m["pts"][0], dtype=float)
            p2 = np.array(m["pts"][1], dtype=float)
            if rt == "wall_edge":
                edge = m["ref"]["edge"]
                if edge in ("start", "end"):
                    _add_dir_line("z", np.array([0.0, 0.0, 1.0]), p1, p2)
                else:
                    ang = round(math.degrees(math.atan2(dirs[wi, 1], dirs[wi, 0])) % 180.0, 1)
                    _add_dir_line(f"h_{ang}", np.array([dirs[wi, 0], dirs[wi, 1], 0.0]), p1, p2)
            elif rt == "opening_edge":
                edge = m["ref"]["edge"]
                if edge in ("start", "end"):
                    _add_dir_line("z", np.array([0.0, 0.0, 1.0]), p1, p2)
                else:
                    ang = round(math.degrees(math.atan2(dirs[wi, 1], dirs[wi, 0])) % 180.0, 1)
                    _add_dir_line(f"h_{ang}", np.array([dirs[wi, 0], dirs[wi, 1], 0.0]), p1, p2)
        elif m["kind"] == "outline":
            pts = [np.array(p, dtype=float) for p in m["pts"]]
            ang = round(math.degrees(math.atan2(dirs[wi, 1], dirs[wi, 0])) % 180.0, 1)
            d_h = np.array([dirs[wi, 0], dirs[wi, 1], 0.0])
            _add_dir_line(f"h_{ang}", d_h, pts[0], pts[1])
            _add_dir_line(f"h_{ang}", d_h, pts[3], pts[2])
            _add_dir_line("z", np.array([0.0, 0.0, 1.0]), pts[1], pts[2])
            _add_dir_line("z", np.array([0.0, 0.0, 1.0]), pts[0], pts[3])

    n_avg = np.zeros(2, dtype=float)
    for wi, cnt in wall_counts.items():
        n_avg += cnt * normals[wi]
    if np.linalg.norm(n_avg) < 1e-3 and wall_counts:
        top_wi = max(wall_counts, key=lambda k: wall_counts[k])
        n_avg = normals[top_wi]
    elif np.linalg.norm(n_avg) >= 1e-3:
        n_avg = n_avg / np.linalg.norm(n_avg)

    cands: list[tuple[float, float, float]] = []

    # 1) Vanishing-point rotation candidates
    vps: list[tuple[str, np.ndarray, np.ndarray]] = []
    for key, (d3, segs) in dir_groups.items():
        vp = _vanishing_point_from_lines(segs)
        if vp is not None:
            u = k_inv @ vp
            un = np.linalg.norm(u)
            if un > 1e-9:
                vps.append((key, d3, u / un))

    for i in range(len(vps)):
        for j in range(i + 1, len(vps)):
            k1, d1, u1 = vps[i]
            k2, d2, u2 = vps[j]
            if abs(float(np.dot(d1, d2))) > 0.94:
                continue
            for s1 in (1.0, -1.0):
                if k1 == "z" and (s1 * u1[1]) > 0.35:
                    continue
                for s2 in (1.0, -1.0):
                    if k2 == "z" and (s2 * u2[1]) > 0.35:
                        continue
                    v1, v2 = s1 * u1, s2 * u2
                    d3_cross = np.cross(d1, d2)
                    v3_cross = np.cross(v1, v2)
                    if np.linalg.norm(d3_cross) < 1e-6 or np.linalg.norm(v3_cross) < 1e-6:
                        continue
                    d3_cross /= np.linalg.norm(d3_cross)
                    v3_cross /= np.linalg.norm(v3_cross)
                    # Solve R_w2c mapping D -> V via SVD Procrustes
                    h_mat = np.outer(v1, d1) + np.outer(v2, d2) + np.outer(v3_cross, d3_cross)
                    uu, _, vt = np.linalg.svd(h_mat)
                    r_w2c = uu @ vt
                    if np.linalg.det(r_w2c) < 0:
                        uu[:, -1] *= -1
                        r_w2c = uu @ vt
                    yaw, pitch, roll = rotation_matrix_to_euler(r_w2c)
                    if abs(pitch) < math.radians(55.0) and abs(roll) < math.radians(35.0):
                        fwd_xy = r_w2c.T[:2, 2]
                        if np.linalg.norm(n_avg) < 1e-3 or float(np.dot(fwd_xy, n_avg)) < 0.35:
                            cands.append((yaw, pitch, roll))

    # 2) Visible-wall yaw candidates
    if np.linalg.norm(n_avg) >= 1e-3:
        yaw0 = math.atan2(-float(n_avg[1]), -float(n_avg[0]))
        for dyaw_deg in (-35.0, 0.0, 35.0):
            for dpitch_deg in (-8.0, 8.0):
                cands.append((yaw0 + math.radians(dyaw_deg), math.radians(dpitch_deg), 0.0))
    else:
        for yaw_deg in (0.0, 90.0, 180.0, -90.0):
            cands.append((math.radians(yaw_deg), 0.0, 0.0))

    # Deduplicate close orientation seeds
    dedup: list[tuple[float, float, float]] = []
    for y, p, r in cands:
        keep = True
        for y0, p0, r0 in dedup:
            dy = abs((y - y0 + math.pi) % (2 * math.pi) - math.pi)
            if dy < 0.15 and abs(p - p0) < 0.15 and abs(r - r0) < 0.15:
                keep = False
                break
        if keep:
            dedup.append((y, p, r))
    return dedup


def _linear_camera_pos(
    marks: list[dict[str, Any]],
    lookup: dict[str, Any],
    r_w2c: np.ndarray,
    focal_px: float,
    width: int,
    height: int,
) -> np.ndarray | None:
    """Linear least-squares estimate of camera center C given R_w2c and 3D features."""
    cx, cy = width * 0.5, height * 0.5
    r1, r2, r3 = r_w2c[0], r_w2c[1], r_w2c[2]
    rows: list[np.ndarray] = []
    rhs: list[float] = []

    def _add_point(pt3d: np.ndarray, px: list[float]) -> None:
        xn = (px[0] - cx) / focal_px
        yn = (px[1] - cy) / focal_px
        a1 = r1 - xn * r3
        a2 = r2 - yn * r3
        rows.append(a1)
        rhs.append(float(np.dot(a1, pt3d)))
        rows.append(a2)
        rhs.append(float(np.dot(a2, pt3d)))

    for m in marks:
        rt = m["ref"]["type"]
        if rt == "corner":
            _add_point(lookup["get_point"](m["ref"]), m["px"])
        elif rt == "outlet_outline":
            for pt3d, obs_xy in zip(lookup["get_outlet_corners"](m["ref"]), m["pts"]):
                _add_point(pt3d, obs_xy)
        elif rt == "wall_edge":
            pa, pb = lookup["get_segment"](m["ref"])
            d = pb - pa
            mom = np.cross(pa, pb)
            for obs_xy in m["pts"]:
                xn = (obs_xy[0] - cx) / focal_px
                yn = (obs_xy[1] - cy) / focal_px
                vw = r_w2c.T @ np.array([xn, yn, 1.0])
                a = np.cross(d, vw)
                an = float(np.linalg.norm(a))
                if an > 1e-6:
                    rows.append(a / an)
                    rhs.append(float(np.dot(vw, mom)) / an)

    if len(rows) < 3:
        return None
    a_mat = np.array(rows, dtype=float)
    b_vec = np.array(rhs, dtype=float)
    if np.linalg.matrix_rank(a_mat) < 3:
        return None
    c_est, *_ = np.linalg.lstsq(a_mat, b_vec, rcond=None)
    if not np.all(np.isfinite(c_est)):
        return None
    c_est[2] = float(np.clip(c_est[2], CAM_Z_MIN, CAM_Z_MAX))
    return c_est


def _init_single_camera(
    photo: dict[str, Any],
    spec: dict[str, Any],
    lookup: dict[str, Any],
    dirs: np.ndarray,
    normals: np.ndarray,
    openings_by_id: dict[str, dict[str, Any]],
    things_by_id: dict[str, dict[str, Any]],
    use_structural_only: bool = True,
) -> tuple[np.ndarray, float]:
    """Find best 6-DOF pose [cx, cy, cz, yaw, pitch, roll] from multiple starting points."""
    width, height = photo["size"]
    f0 = photo["focal_px"]
    scale_1500 = 1500.0 / float(width)
    corners = lookup["corners"]
    cent = np.mean(corners, axis=0)
    span = float(np.max(np.linalg.norm(corners - cent, axis=1)))
    span = max(span, 60.0)

    marks_sub = [
        m
        for m in photo["marks"]
        if m["ref"]["type"] in ("corner", "wall_edge", "outlet_outline")
    ]
    if not use_structural_only or sum(8 if m["kind"] == "outline" else 2 for m in marks_sub) < 6:
        marks_sub = photo["marks"]

    rot_cands = _candidate_rotations_for_photo(
        photo, spec, dirs, normals, openings_by_id, things_by_id
    )

    scored_starts: list[tuple[float, np.ndarray]] = []
    lb = np.array([cent[0] - 5 * span, cent[1] - 5 * span, CAM_Z_MIN, -math.pi * 2, -1.1, -0.7])
    ub = np.array([cent[0] + 5 * span, cent[1] + 5 * span, CAM_Z_MAX, math.pi * 2, 1.1, 0.7])

    def _res_cam(x: np.ndarray) -> np.ndarray:
        rm = camera_rotation_matrix(x[3], x[4], x[5])
        rv, _ = _mark_residuals(marks_sub, lookup, x[:3], rm, f0, width, height, scale_1500)
        return np.array(rv, dtype=float)

    for yaw, pitch, roll in rot_cands:
        r_w2c = camera_rotation_matrix(yaw, pitch, roll)
        fwd_xy = r_w2c.T[:2, 2]
        pos_cands = [
            np.array([cent[0] - 0.35 * span * fwd_xy[0], cent[1] - 0.35 * span * fwd_xy[1], 57.5]),
            np.array([cent[0], cent[1], 57.5]),
        ]
        c_lin = _linear_camera_pos(marks_sub, lookup, r_w2c, f0, width, height)
        if c_lin is not None and float(np.linalg.norm(c_lin[:2] - cent)) < 4.0 * span:
            pos_cands.insert(0, c_lin)

        for c0 in pos_cands:
            x0 = np.array([c0[0], c0[1], float(np.clip(c0[2], CAM_Z_MIN, CAM_Z_MAX)), yaw, pitch, roll])
            x0 = np.clip(x0, lb + 1e-6, ub - 1e-6)
            rv0 = _res_cam(x0)
            # soft_l1 proxy score at f_scale=4.0
            score = float(np.sum(np.sqrt(1.0 + (rv0 / 4.0) ** 2) - 1.0))
            scored_starts.append((score, x0))

    scored_starts.sort(key=lambda item: item[0])
    # Polish top 5 diverse starting points
    best_pose = None
    best_cost = float("inf")
    for _, x0 in scored_starts[:5]:
        sol = least_squares(
            _res_cam,
            x0,
            bounds=(lb, ub),
            loss="soft_l1",
            f_scale=4.0,
            max_nfev=45,
        )
        if sol.cost < best_cost:
            best_cost = float(sol.cost)
            best_pose = sol.x.copy()

    assert best_pose is not None
    # Wrap yaw to [-pi, pi]
    best_pose[3] = (best_pose[3] + math.pi) % (2 * math.pi) - math.pi
    return best_pose, best_cost


def _ray_intersect_wall(
    cam_pos: np.ndarray,
    r_w2c: np.ndarray,
    focal_px: float,
    width: int,
    height: int,
    px: list[float],
    wall_p0: np.ndarray,
    wall_dir: np.ndarray,
    wall_normal: np.ndarray,
    v_depth: float = 0.0,
) -> tuple[float, float] | None:
    """Intersect pixel ray with plane v = v_depth on a wall; return (u_along, z_up)."""
    xn = (px[0] - width * 0.5) / focal_px
    yn = (px[1] - height * 0.5) / focal_px
    ray = r_w2c.T @ np.array([xn, yn, 1.0], dtype=float)
    n3 = np.array([wall_normal[0], wall_normal[1], 0.0], dtype=float)
    denom = float(np.dot(ray, n3))
    if abs(denom) < 1e-6:
        return None
    plane_pt = np.array([wall_p0[0] + v_depth * wall_normal[0], wall_p0[1] + v_depth * wall_normal[1], 0.0])
    t = float(np.dot(plane_pt - cam_pos, n3)) / denom
    if t <= 1.0:
        return None
    hit = cam_pos + t * ray
    u = float(np.dot(hit[:2] - wall_p0, wall_dir))
    return u, float(hit[2])


def _seed_openings_and_things(
    spec: dict[str, Any],
    obs: dict[str, Any],
    cam_poses: list[np.ndarray],
    cam_focals: list[float],
    ceiling_h: float,
    lengths: np.ndarray,
    openings_vals: dict[str, dict[str, float]],
    things_vals: dict[str, dict[str, Any]],
) -> None:
    """Initialize non-taped openings and things via ray-wall intersections and quick local fit."""
    dirs = spec["closure"].dirs
    normals = spec["closure"].normals
    corners = wall_corners_2d(lengths, dirs)
    wid_idx = spec["wall_id_to_idx"]

    # Seed openings via wall-plane ray intersection
    for op in spec["openings"]:
        oid = op["id"]
        wi = wid_idx[op["wall"]]
        u_samples: list[float] = []
        z_samples: list[float] = []
        u_start_samples: list[float] = []
        u_end_samples: list[float] = []
        z_bot_samples: list[float] = []
        z_top_samples: list[float] = []

        for pi, photo in enumerate(obs["photos"]):
            w_px, h_px = photo["size"]
            pose = cam_poses[pi]
            rm = camera_rotation_matrix(pose[3], pose[4], pose[5])
            f_px = cam_focals[pi]
            for m in photo["marks"]:
                ref = m["ref"]
                if ref["type"] == "opening_corner" and ref["id"] == oid:
                    res = _ray_intersect_wall(
                        pose[:3], rm, f_px, w_px, h_px, m["px"], corners[wi], dirs[wi], normals[wi]
                    )
                    if res is None:
                        continue
                    u, z = res
                    u_samples.append(u)
                    z_samples.append(z)
                    c = ref["corner"]
                    if c.endswith("start"):
                        u_start_samples.append(u)
                    else:
                        u_end_samples.append(u)
                    if c.startswith("bottom"):
                        z_bot_samples.append(z)
                    else:
                        z_top_samples.append(z)
                elif ref["type"] == "opening_edge" and ref["id"] == oid:
                    edge = ref["edge"]
                    for pt in m["pts"]:
                        res = _ray_intersect_wall(
                            pose[:3], rm, f_px, w_px, h_px, pt, corners[wi], dirs[wi], normals[wi]
                        )
                        if res is None:
                            continue
                        u, z = res
                        if edge == "start":
                            u_start_samples.append(u)
                        elif edge == "end":
                            u_end_samples.append(u)
                        elif edge == "bottom":
                            z_bot_samples.append(z)
                        elif edge == "top":
                            z_top_samples.append(z)

        ov = openings_vals[oid]
        fmap = op["fields"]
        if not fmap["at"][0] and u_start_samples:
            ov["at"] = float(np.clip(np.median(u_start_samples), 0.0, max(lengths[wi] - 4.0, 0.0)))
        if not fmap["width"][0] and u_start_samples and u_end_samples:
            ov["width"] = float(np.clip(np.median(u_end_samples) - ov["at"], 6.0, lengths[wi]))
        elif not fmap["width"][0] and u_end_samples:
            ov["width"] = float(np.clip(np.median(u_end_samples) - ov["at"], 6.0, lengths[wi]))
        if not fmap["z"][0] and z_bot_samples:
            ov["z"] = float(np.clip(np.median(z_bot_samples), 0.0, ceiling_h - 6.0))
        if not fmap["height"][0] and z_top_samples:
            ov["height"] = float(np.clip(np.median(z_top_samples) - ov["z"], 6.0, ceiling_h))

    # Seed things (outlet via wall plane, general things via local 5-DOF soft_l1 fit)
    for th in spec["things"]:
        tid = th["id"]
        wi = wid_idx[th["wall"]]
        tv = things_vals[tid]
        fmap = th["fields"]
        if th["is_outlet"]:
            at_s, z_s = [], []
            sw, sd, sh = tv["size"]
            for pi, photo in enumerate(obs["photos"]):
                w_px, h_px = photo["size"]
                pose = cam_poses[pi]
                rm = camera_rotation_matrix(pose[3], pose[4], pose[5])
                f_px = cam_focals[pi]
                for m in photo["marks"]:
                    ref = m["ref"]
                    if ref["type"] == "outlet_outline" and ref["id"] == tid:
                        hits = [
                            _ray_intersect_wall(
                                pose[:3], rm, f_px, w_px, h_px, pt, corners[wi], dirs[wi], normals[wi], sd
                            )
                            for pt in m["pts"]
                        ]
                        if all(h is not None for h in hits):
                            us = [h[0] for h in hits if h is not None]
                            zs = [h[1] for h in hits if h is not None]
                            at_s.append(min(us))
                            z_s.append(min(zs))
                    elif ref["type"] == "thing_corner" and ref["id"] == tid:
                        u_side, v_side, z_side = ref["corner"].split("_")
                        vd = 0.0 if v_side == "wall" else sd
                        hit = _ray_intersect_wall(
                            pose[:3], rm, f_px, w_px, h_px, m["px"], corners[wi], dirs[wi], normals[wi], vd
                        )
                        if hit is not None:
                            at_s.append(hit[0] if u_side == "start" else hit[0] - sw)
                            z_s.append(hit[1] if z_side == "bottom" else hit[1] - sh)
            if not fmap["at"][0] and at_s:
                tv["at"] = float(np.clip(np.median(at_s), 0.0, lengths[wi]))
            if not fmap["z"][0] and z_s:
                tv["z"] = float(np.clip(np.median(z_s), 0.0, ceiling_h))
        else:
            # Collect all thing_corner marks across photos for this thing
            obs_items: list[tuple[int, dict[str, Any]]] = []
            for pi, photo in enumerate(obs["photos"]):
                for m in photo["marks"]:
                    if m["ref"]["type"] == "thing_corner" and m["ref"]["id"] == tid:
                        obs_items.append((pi, m))
            if not obs_items:
                continue
            free_keys = [k for k in ("at", "z", "w", "d", "h") if not fmap[k][0]]
            if not free_keys:
                continue
            init_map = {
                "at": tv["at"],
                "z": tv["z"],
                "w": tv["size"][0],
                "d": tv["size"][1],
                "h": tv["size"][2],
            }
            bounds_map = {
                "at": (0.0, max(float(lengths[wi]), 200.0)),
                "z": (0.0, max(ceiling_h, 120.0)),
                "w": (0.5, 300.0),
                "d": (0.5, 300.0),
                "h": (0.5, 200.0),
            }
            x0 = np.array([init_map[k] for k in free_keys], dtype=float)
            lb = np.array([bounds_map[k][0] for k in free_keys], dtype=float)
            ub = np.array([bounds_map[k][1] for k in free_keys], dtype=float)
            x0 = np.clip(x0, lb + 1e-3, ub - 1e-3)

            def _res_thing(x: np.ndarray) -> np.ndarray:
                cur = dict(init_map)
                for k, val in zip(free_keys, x):
                    cur[k] = float(val)
                rv: list[float] = []
                for pi, m in obs_items:
                    photo = obs["photos"][pi]
                    w_px, h_px = photo["size"]
                    scale_1500 = 1500.0 / float(w_px)
                    pose = cam_poses[pi]
                    rm = camera_rotation_matrix(pose[3], pose[4], pose[5])
                    u_side, v_side, z_side = m["ref"]["corner"].split("_")
                    u = cur["at"] if u_side == "start" else cur["at"] + cur["w"]
                    v = 0.0 if v_side == "wall" else cur["d"]
                    z = cur["z"] if z_side == "bottom" else cur["z"] + cur["h"]
                    pt3d = wall_point_3d(wi, u, v, z, corners, dirs, normals)
                    uv, _ = project_point(pt3d, pose[:3], rm, cam_focals[pi], w_px, h_px)
                    diff = (uv - np.array(m["px"], dtype=float)) * math.sqrt(m["weight"]) * scale_1500
                    rv.extend([float(diff[0]), float(diff[1])])
                return np.array(rv, dtype=float)

            sol = least_squares(_res_thing, x0, bounds=(lb, ub), loss="soft_l1", f_scale=4.0, max_nfev=60)
            for k, val in zip(free_keys, sol.x):
                init_map[k] = float(val)
            tv["at"] = init_map["at"]
            tv["z"] = init_map["z"]
            tv["size"] = [init_map["w"], init_map["d"], init_map["h"]]


def solve_room(
    observations: dict[str, Any] | str | Path,
    room: dict[str, Any] | str | Path | None = None,
    base_dir: Path | None = None,
) -> SolveResult:
    """Solve camera poses and non-taped room dimensions via bundle adjustment."""
    if isinstance(observations, (str, Path)):
        obs_path = Path(observations)
        base_dir = base_dir or obs_path.parent
        raw_obs = json.loads(obs_path.read_text(encoding="utf-8"))
    else:
        raw_obs = copy.deepcopy(observations)

    if room is None:
        room_dict = raw_obs.get("room")
        if room_dict is None:
            raise ValidationError("room specification must be provided or embedded in observations")
    elif isinstance(room, (str, Path)):
        room_dict = json.loads(Path(room).read_text(encoding="utf-8"))
    else:
        room_dict = copy.deepcopy(room)

    obs = validate_observations(raw_obs, room=room_dict, base_dir=base_dir)
    spec = _parse_room_spec(room_dict, obs)
    _check_scale_known(spec, obs)

    for photo in obs["photos"]:
        if _photo_constraint_count(photo) < 6:
            raise RefusalError(
                f"Photo '{photo['id']}' cannot be placed: at least 6 scalar constraints (e.g. 3 marks) are required."
            )

    openings_by_id = {o["id"]: o for o in spec["openings"]}
    things_by_id = {t["id"]: t for t in spec["things"]}
    closure: WallClosure = spec["closure"]

    # Initialize neutral starting values (no hand-picked ground truth)
    ceiling_h = spec["ceil_val"] if spec["ceil_taped"] else 96.0
    alpha = np.zeros(closure.dof, dtype=float)
    lengths = closure.lengths_from_alpha(alpha)

    openings_vals: dict[str, dict[str, float]] = {}
    for op in spec["openings"]:
        wi = spec["wall_id_to_idx"][op["wall"]]
        lw = float(lengths[wi])
        fmap = op["fields"]
        openings_vals[op["id"]] = {
            "wall": op["wall"],
            "at": fmap["at"][1] if fmap["at"][0] else 0.25 * lw,
            "width": fmap["width"][1] if fmap["width"][0] else 0.25 * lw,
            "z": fmap["z"][1] if fmap["z"][0] else (0.0 if op["kind"] == "door" else 0.35 * ceiling_h),
            "height": fmap["height"][1] if fmap["height"][0] else (0.8 * ceiling_h if op["kind"] == "door" else 0.35 * ceiling_h),
        }

    things_vals: dict[str, dict[str, Any]] = {}
    for th in spec["things"]:
        wi = spec["wall_id_to_idx"][th["wall"]]
        lw = float(lengths[wi])
        fmap = th["fields"]
        things_vals[th["id"]] = {
            "wall": th["wall"],
            "at": fmap["at"][1] if fmap["at"][0] else 0.25 * lw,
            "z": fmap["z"][1] if fmap["z"][0] else 0.0,
            "size": [
                fmap["w"][1] if fmap["w"][0] else 24.0,
                fmap["d"][1] if fmap["d"][0] else 24.0,
                fmap["h"][1] if fmap["h"][0] else 34.0,
            ],
        }

    # Check if metric scale comes purely from an outlet plate (no taped metric length)
    has_taped_metric = (
        (spec["ceil_taped"] and (spec["ceil_val"] or 0.0) > 0)
        or any(v > 0 for v in spec["taped_walls"].values())
        or any(is_t and (v or 0.0) > 0 for op in spec["openings"] for is_t, v in op["fields"].values())
        or any(
            is_t and not th["is_outlet"] and (v or 0.0) > 0
            for th in spec["things"]
            for is_t, v in th["fields"].values()
        )
    )

    # Stage 1: Initial per-camera placement
    lookup = room_feature_lookup(
        ceiling_h, lengths, closure.dirs, closure.normals, spec["wall_id_to_idx"], openings_vals, things_vals
    )
    cam_poses: list[np.ndarray] = []
    cam_focals: list[float] = [float(p["focal_px"]) for p in obs["photos"]]
    for photo in obs["photos"]:
        pose, _ = _init_single_camera(
            photo, spec, lookup, closure.dirs, closure.normals, openings_by_id, things_by_id
        )
        cam_poses.append(pose)

    # Stage 1b: Structural warm-up (cameras + ceiling + wall_alpha) on structural + taped + outlet marks
    struct_marks_per_photo: list[list[dict[str, Any]]] = []
    for p in obs["photos"]:
        sm = [
            m
            for m in p["marks"]
            if m["ref"]["type"] in ("corner", "wall_edge", "outlet_outline")
            or (m["ref"]["type"] == "opening_corner" and openings_by_id[m["ref"]["id"]]["fields"]["at"][0])
        ]
        struct_marks_per_photo.append(sm)

    # If no taped metric length (scale from outlet only), temporarily anchor wall 0 to estimate relative shape,
    # compute global scale factor S from outlet apparent size, and rescale everything before BA!
    if not has_taped_metric and closure.n_walls >= 3:
        temp_closure = build_wall_closure(spec["turns"], {0: 100.0})
        t_alpha = np.zeros(temp_closure.dof, dtype=float)
        n_cams = len(obs["photos"])

        def _pack_shape(poses: list[np.ndarray], c_h: float, al: np.ndarray) -> np.ndarray:
            return np.concatenate([np.concatenate(poses), np.array([c_h]), al])

        def _res_shape(x: np.ndarray) -> np.ndarray:
            poses = [x[6 * i : 6 * (i + 1)] for i in range(n_cams)]
            c_h = float(x[6 * n_cams])
            al = x[6 * n_cams + 1 :]
            ls = temp_closure.lengths_from_alpha(al)
            lk = room_feature_lookup(
                c_h, ls, temp_closure.dirs, temp_closure.normals, spec["wall_id_to_idx"], openings_vals, things_vals
            )
            rv: list[float] = []
            for pi, photo in enumerate(obs["photos"]):
                sm = [m for m in struct_marks_per_photo[pi] if m["ref"]["type"] in ("corner", "wall_edge")]
                if sm:
                    r_p, _ = _mark_residuals(
                        sm,
                        lk,
                        poses[pi][:3],
                        camera_rotation_matrix(poses[pi][3], poses[pi][4], poses[pi][5]),
                        cam_focals[pi],
                        photo["size"][0],
                        photo["size"][1],
                        1500.0 / photo["size"][0],
                    )
                    rv.extend(r_p)
            return np.array(rv, dtype=float)

        x_sh0 = _pack_shape(cam_poses, ceiling_h, t_alpha)
        if len(_res_shape(x_sh0)) >= len(x_sh0):
            lb_sh = np.concatenate(
                [np.tile([-1000.0, -1000.0, 20.0, -2 * math.pi, -1.1, -0.7], n_cams), [40.0], np.full(temp_closure.dof, -400.0)]
            )
            ub_sh = np.concatenate(
                [np.tile([1000.0, 1000.0, 150.0, 2 * math.pi, 1.1, 0.7], n_cams), [300.0], np.full(temp_closure.dof, 400.0)]
            )
            x_sh0 = np.clip(x_sh0, lb_sh + 1e-4, ub_sh - 1e-4)
            sol_sh = least_squares(_res_shape, x_sh0, bounds=(lb_sh, ub_sh), loss="soft_l1", f_scale=4.0, max_nfev=80)
            cam_poses = [sol_sh.x[6 * i : 6 * (i + 1)].copy() for i in range(n_cams)]
            ceiling_h = float(sol_sh.x[6 * n_cams])
            lengths = temp_closure.lengths_from_alpha(sol_sh.x[6 * n_cams + 1 :])

            # Estimate global metric scale S from observed outlet size on its wall
            tcorners = wall_corners_2d(lengths, temp_closure.dirs)
            scale_ratios: list[float] = []
            for pi, photo in enumerate(obs["photos"]):
                rm = camera_rotation_matrix(cam_poses[pi][3], cam_poses[pi][4], cam_poses[pi][5])
                w_px, h_px = photo["size"]
                for m in photo["marks"]:
                    if m["ref"]["type"] == "outlet_outline":
                        th = things_by_id[m["ref"]["id"]]
                        wi = spec["wall_id_to_idx"][th["wall"]]
                        hits = [
                            _ray_intersect_wall(
                                cam_poses[pi][:3],
                                rm,
                                cam_focals[pi],
                                w_px,
                                h_px,
                                pt,
                                tcorners[wi],
                                temp_closure.dirs[wi],
                                temp_closure.normals[wi],
                                0.0,
                            )
                            for pt in m["pts"]
                        ]
                        if all(h is not None for h in hits):
                            us = [h[0] for h in hits if h is not None]
                            zs = [h[1] for h in hits if h is not None]
                            obs_w = max(us) - min(us)
                            obs_h = max(zs) - min(zs)
                            if obs_w > 0.1 and obs_h > 0.1:
                                scale_ratios.append(OUTLET_SIZE[0] / obs_w)
                                scale_ratios.append(OUTLET_SIZE[2] / obs_h)
            if scale_ratios:
                s_factor = float(np.median(scale_ratios))
                s_factor = float(np.clip(s_factor, 0.2, 5.0))
                lengths = lengths * s_factor
                ceiling_h = float(np.clip(ceiling_h * s_factor, 60.0, 240.0))
                for cp in cam_poses:
                    cp[:3] *= s_factor
                    cp[2] = float(np.clip(cp[2], CAM_Z_MIN, CAM_Z_MAX))
                alpha = closure.alpha_from_lengths(lengths)

    # Structural warm-up at metric scale (if structural marks exist)
    n_cams = len(obs["photos"])
    total_struct = sum(len(sm) for sm in struct_marks_per_photo)
    if total_struct >= 6:
        # First seed any outlets so outlet_outline contributes in warm-up
        _seed_openings_and_things(
            spec, obs, cam_poses, cam_focals, ceiling_h, lengths, openings_vals, things_vals
        )
        # Re-polish any camera that looks badly placed
        lookup = room_feature_lookup(
            ceiling_h, lengths, closure.dirs, closure.normals, spec["wall_id_to_idx"], openings_vals, things_vals
        )
        for pi, photo in enumerate(obs["photos"]):
            rm = camera_rotation_matrix(cam_poses[pi][3], cam_poses[pi][4], cam_poses[pi][5])
            _, errs = _mark_residuals(
                struct_marks_per_photo[pi] or photo["marks"],
                lookup,
                cam_poses[pi][:3],
                rm,
                cam_focals[pi],
                photo["size"][0],
                photo["size"][1],
                1500.0 / photo["size"][0],
            )
            if errs and float(np.median(errs)) > 15.0:
                pose, _ = _init_single_camera(
                    photo, spec, lookup, closure.dirs, closure.normals, openings_by_id, things_by_id, False
                )
                cam_poses[pi] = pose

        # Joint structural warm-up (cameras + ceiling + wall_alpha) on structural + outlet marks
        x_w0_parts: list[float] = []
        lb_w_parts: list[float] = []
        ub_w_parts: list[float] = []
        for pi in range(n_cams):
            p = cam_poses[pi]
            x_w0_parts.extend([p[0], p[1], float(np.clip(p[2], CAM_Z_MIN, CAM_Z_MAX)), p[3], p[4], p[5]])
            lb_w_parts.extend([-1500.0, -1500.0, CAM_Z_MIN, -2 * math.pi, -1.1, -0.7])
            ub_w_parts.extend([1500.0, 1500.0, CAM_Z_MAX, 2 * math.pi, 1.1, 0.7])
        w_ceil_idx: int | None = None
        if not spec["ceil_taped"]:
            w_ceil_idx = len(x_w0_parts)
            x_w0_parts.append(ceiling_h)
            lb_w_parts.append(60.0)
            ub_w_parts.append(240.0)
        w_alpha_slice = slice(len(x_w0_parts), len(x_w0_parts) + closure.dof)
        x_w0_parts.extend(float(v) for v in alpha)
        lb_w_parts.extend([-600.0] * closure.dof)
        ub_w_parts.extend([600.0] * closure.dof)

        def _res_struct_warm(xw: np.ndarray) -> np.ndarray:
            ch = spec["ceil_val"] if w_ceil_idx is None else float(xw[w_ceil_idx])
            assert ch is not None
            ls = closure.lengths_from_alpha(xw[w_alpha_slice])
            lk = room_feature_lookup(
                ch, ls, closure.dirs, closure.normals, spec["wall_id_to_idx"], openings_vals, things_vals
            )
            rv: list[float] = [max(0.0, 6.0 - float(li)) * 50.0 for li in ls]
            for pi, photo in enumerate(obs["photos"]):
                sm = struct_marks_per_photo[pi]
                if not sm:
                    continue
                cp = xw[6 * pi : 6 * (pi + 1)]
                rm = camera_rotation_matrix(float(cp[3]), float(cp[4]), float(cp[5]))
                rp, _ = _mark_residuals(
                    sm, lk, cp[:3], rm, cam_focals[pi], photo["size"][0], photo["size"][1], 1500.0 / photo["size"][0]
                )
                rv.extend(rp)
            return np.array(rv, dtype=float)

        xw0 = np.clip(np.array(x_w0_parts), np.array(lb_w_parts) + 1e-5, np.array(ub_w_parts) - 1e-5)
        if len(_res_struct_warm(xw0)) >= len(xw0):
            sol_w = least_squares(
                _res_struct_warm,
                xw0,
                bounds=(np.array(lb_w_parts), np.array(ub_w_parts)),
                loss="soft_l1",
                f_scale=4.0,
                max_nfev=100,
            )
            cam_poses = [sol_w.x[6 * pi : 6 * (pi + 1)].copy() for pi in range(n_cams)]
            if w_ceil_idx is not None:
                ceiling_h = float(sol_w.x[w_ceil_idx])
            alpha = sol_w.x[w_alpha_slice].copy()
            lengths = closure.lengths_from_alpha(alpha)

    # Stage 2: Seed all non-taped openings & things from placed cameras
    _seed_openings_and_things(
        spec, obs, cam_poses, cam_focals, ceiling_h, lengths, openings_vals, things_vals
    )

    # Stage 3: Full Joint Bundle Adjustment
    # Build flat parameter vector x with names and bounds
    param_names: list[str] = []
    x0_parts: list[float] = []
    lb_parts: list[float] = []
    ub_parts: list[float] = []
    param_scales: list[float] = []

    cam_slices: list[slice] = []
    for pi, photo in enumerate(obs["photos"]):
        pid = photo["id"]
        f0 = photo["focal_px"]
        s_idx = len(x0_parts)
        pose = cam_poses[pi]
        vals = [pose[0], pose[1], float(np.clip(pose[2], CAM_Z_MIN, CAM_Z_MAX)), pose[3], pose[4], pose[5], cam_focals[pi]]
        names = [
            f"cam.{pid}.cx",
            f"cam.{pid}.cy",
            f"cam.{pid}.cz",
            f"cam.{pid}.yaw",
            f"cam.{pid}.pitch",
            f"cam.{pid}.roll",
            f"cam.{pid}.focal",
        ]
        lbs = [-1500.0, -1500.0, CAM_Z_MIN, -2 * math.pi, -1.1, -0.7, f0 * (1.0 - FOCAL_FIT_FRAC)]
        ubs = [1500.0, 1500.0, CAM_Z_MAX, 2 * math.pi, 1.1, 0.7, f0 * (1.0 + FOCAL_FIT_FRAC)]
        scales = [1.0, 1.0, 1.0, 0.02, 0.02, 0.02, 20.0]
        x0_parts.extend(vals)
        lb_parts.extend(lbs)
        ub_parts.extend(ubs)
        param_names.extend(names)
        param_scales.extend(scales)
        cam_slices.append(slice(s_idx, s_idx + 7))

    ceil_idx: int | None = None
    if not spec["ceil_taped"]:
        ceil_idx = len(x0_parts)
        param_names.append("ceiling")
        x0_parts.append(ceiling_h)
        lb_parts.append(60.0)
        ub_parts.append(240.0)
        param_scales.append(1.0)

    alpha_slice = slice(len(x0_parts), len(x0_parts) + closure.dof)
    for k in range(closure.dof):
        param_names.append(f"wall_alpha[{k}]")
        x0_parts.append(float(alpha[k]))
        lb_parts.append(-600.0)
        ub_parts.append(600.0)
        param_scales.append(1.0)

    opening_param_idx: dict[tuple[str, str], int] = {}
    for op in spec["openings"]:
        oid = op["id"]
        ov = openings_vals[oid]
        for k, lb_v, ub_v in (("at", 0.0, 800.0), ("width", 4.0, 400.0), ("height", 4.0, 200.0), ("z", 0.0, 200.0)):
            if not op["fields"][k][0]:
                opening_param_idx[(oid, k)] = len(x0_parts)
                param_names.append(f"opening.{oid}.{k}")
                x0_parts.append(float(ov[k]))
                lb_parts.append(lb_v)
                ub_parts.append(ub_v)
                param_scales.append(1.0)

    thing_param_idx: dict[tuple[str, str], int] = {}
    for th in spec["things"]:
        tid = th["id"]
        tv = things_vals[tid]
        size_map = {"w": tv["size"][0], "d": tv["size"][1], "h": tv["size"][2]}
        for k, lb_v, ub_v in (
            ("at", 0.0, 800.0),
            ("z", 0.0, 200.0),
            ("w", 0.5, 400.0),
            ("d", 0.1, 400.0),
            ("h", 0.5, 200.0),
        ):
            if not th["fields"][k][0]:
                thing_param_idx[(tid, k)] = len(x0_parts)
                param_names.append(f"thing.{tid}.{k}")
                val = tv[k] if k in ("at", "z") else size_map[k]
                x0_parts.append(float(val))
                lb_parts.append(lb_v)
                ub_parts.append(ub_v)
                param_scales.append(1.0)

    x0 = np.array(x0_parts, dtype=float)
    lb = np.array(lb_parts, dtype=float)
    ub = np.array(ub_parts, dtype=float)
    x0 = np.clip(x0, lb + 1e-6, ub - 1e-6)

    def _unpack_state(x: np.ndarray) -> tuple[float, np.ndarray, dict[str, dict[str, float]], dict[str, dict[str, Any]]]:
        c_h = spec["ceil_val"] if ceil_idx is None else float(x[ceil_idx])
        assert c_h is not None
        al = x[alpha_slice]
        ls = closure.lengths_from_alpha(al)
        ops = {k: dict(v) for k, v in openings_vals.items()}
        for (oid, fk), idx in opening_param_idx.items():
            ops[oid][fk] = float(x[idx])
        ths = {
            k: {"wall": v["wall"], "at": v["at"], "z": v["z"], "size": list(v["size"])}
            for k, v in things_vals.items()
        }
        for (tid, fk), idx in thing_param_idx.items():
            if fk in ("at", "z"):
                ths[tid][fk] = float(x[idx])
            else:
                s_i = ("w", "d", "h").index(fk)
                ths[tid]["size"][s_i] = float(x[idx])
        return c_h, ls, ops, ths

    def _residual_vec(x: np.ndarray) -> np.ndarray:
        c_h, ls, ops, ths = _unpack_state(x)
        lk = room_feature_lookup(
            c_h, ls, closure.dirs, closure.normals, spec["wall_id_to_idx"], ops, ths
        )
        # Fixed-length soft wall length positivity guard
        rv: list[float] = [max(0.0, 6.0 - float(li)) * 50.0 for li in ls]
        for pi, photo in enumerate(obs["photos"]):
            cp = x[cam_slices[pi]]
            rm = camera_rotation_matrix(float(cp[3]), float(cp[4]), float(cp[5]))
            rp, _ = _mark_residuals(
                photo["marks"],
                lk,
                cp[:3],
                rm,
                float(cp[6]),
                photo["size"][0],
                photo["size"][1],
                1500.0 / float(photo["size"][0]),
            )
            rv.extend(rp)
        return np.array(rv, dtype=float)

    # First polish with moderate f_scale, then tight f_scale=2.0
    sol1 = least_squares(
        _residual_vec,
        x0,
        bounds=(lb, ub),
        loss="soft_l1",
        f_scale=6.0,
        ftol=1e-9,
        xtol=1e-9,
        gtol=1e-9,
        max_nfev=300,
    )
    sol = least_squares(
        _residual_vec,
        sol1.x,
        bounds=(lb, ub),
        loss="soft_l1",
        f_scale=2.0,
        ftol=1e-11,
        xtol=1e-11,
        gtol=1e-11,
        max_nfev=400,
    )

    x_hat = sol.x
    c_h, ls, ops, ths = _unpack_state(x_hat)
    if np.any(ls < 6.0):
        raise RefusalError("Solver converged to invalid negative/tiny wall length.")

    lk = room_feature_lookup(
        c_h, ls, closure.dirs, closure.normals, spec["wall_id_to_idx"], ops, ths
    )

    # Collect per-mark errors and check Refusal 2 (photo placement)
    mark_errors: list[dict[str, Any]] = []
    cam_row_slices: list[slice] = []
    row_cursor = 0
    for pi, photo in enumerate(obs["photos"]):
        cp = x_hat[cam_slices[pi]]
        rm = camera_rotation_matrix(float(cp[3]), float(cp[4]), float(cp[5]))
        w_px, h_px = photo["size"]
        scale_1500 = 1500.0 / float(w_px)
        rv_p, raw_errs = _mark_residuals(
            photo["marks"], lk, cp[:3], rm, float(cp[6]), w_px, h_px, scale_1500
        )
        cam_row_slices.append(slice(row_cursor, row_cursor + len(rv_p)))
        row_cursor += len(rv_p)

        errs_1500 = [e * scale_1500 for e in raw_errs]
        med_err = float(np.median(errs_1500)) if errs_1500 else float("inf")
        if med_err > MAX_MEDIAN_ERR_1500 or (len(errs_1500) <= 3 and max(errs_1500) > MAX_MEDIAN_ERR_1500):
            raise RefusalError(
                f"Photo '{photo['id']}' cannot be placed (median error {med_err:.1f} px at 1500px width)."
            )

        # Verify majority of points are in front of the camera
        in_front = 0
        total_pts = 0
        for m in photo["marks"]:
            if m["kind"] == "point":
                _, zc = project_point(lk["get_point"](m["ref"]), cp[:3], rm, float(cp[6]), w_px, h_px)
                total_pts += 1
                if zc > 1.0:
                    in_front += 1
            elif m["kind"] == "line":
                pa, pb = lk["get_segment"](m["ref"])
                total_pts += 1
                if project_segment(pa, pb, cp[:3], rm, float(cp[6]), w_px, h_px) is not None:
                    in_front += 1
            else:
                for pt3d in lk["get_outlet_corners"](m["ref"]):
                    _, zc = project_point(pt3d, cp[:3], rm, float(cp[6]), w_px, h_px)
                    total_pts += 1
                    if zc > 1.0:
                        in_front += 1
        if total_pts == 0 or in_front < 0.5 * total_pts:
            raise RefusalError(f"Photo '{photo['id']}' cannot be placed (features behind camera).")

        for mi, (m, er, e15) in enumerate(zip(photo["marks"], raw_errs, errs_1500)):
            mark_errors.append(
                {
                    "photo": photo["id"],
                    "mark_index": mi,
                    "kind": m["kind"],
                    "ref": m["ref"],
                    "weight": m["weight"],
                    "error_px": round(float(er), 3),
                    "error_1500_px": round(float(e15), 3),
                    "within_4px": bool(e15 <= 4.0),
                }
            )

    # Refusal 3 & Jacobian covariance (strip fixed-length wall-positivity guard rows)
    n_guard = closure.n_walls
    jac = sol.jac[n_guard:]
    r_vec = sol.fun[n_guard:]
    if len(r_vec) < len(x_hat):
        raise RefusalError("Underdetermined system: fewer scalar residuals than unknowns.")

    # Robust IRLS weights from soft_l1 (f_scale = 2.0)
    f_scale = 2.0
    w_rob = 1.0 / np.sqrt(1.0 + (r_vec / f_scale) ** 2)
    j_w = jac * np.sqrt(w_rob)[:, None]

    # Check individual camera Jacobian blocks for pose identifiability
    for pi, photo in enumerate(obs["photos"]):
        cs = cam_slices[pi]
        # Exclude focal (last col) which is tightly bounded; check 6-DOF pose block
        j_cam = j_w[cam_row_slices[pi], cs.start : cs.start + 6]
        col_scales = np.array([1.0, 1.0, 1.0, 0.02, 0.02, 0.02])
        _, s_cam, _ = np.linalg.svd(j_cam * col_scales[None, :], full_matrices=False)
        if len(s_cam) < 6 or s_cam[-1] < 1e-4 * max(float(s_cam[0]), 1.0):
            raise RefusalError(
                f"Photo '{photo['id']}' cannot be placed (camera pose is undetermined by its marks)."
            )

    # Check global identifiability of room parameters via SVD on scaled J_w
    scale_arr = np.array(param_scales, dtype=float)
    j_scaled = j_w * scale_arr[None, :]
    _, s_all, vt_all = np.linalg.svd(j_scaled, full_matrices=False)
    s_max = max(float(s_all[0]), 1.0)
    room_start_col = 7 * len(obs["photos"])

    # Check zero columns first
    for idx in range(room_start_col, len(x_hat)):
        if float(np.linalg.norm(j_w[:, idx])) < 1e-7:
            raise RefusalError(f"Parameter '{param_names[idx]}' is not determined by the marks (no observations).")

    # Check near-null singular vectors involving room parameters
    null_rows = [i for i, sv in enumerate(s_all) if sv < 1e-6 * s_max]
    if null_rows:
        bad_params: list[str] = []
        for nr in null_rows:
            vec = vt_all[nr]
            for idx in range(room_start_col, len(x_hat)):
                if abs(float(vec[idx])) > 1e-3:
                    bad_params.append(param_names[idx])
        if bad_params:
            raise RefusalError(
                f"Parameters not determined by the marks: {', '.join(sorted(set(bad_params)))}."
            )
        raise RefusalError("Solver Jacobian is singular: model parameters are not determined by the marks.")

    try:
        cov_1px = np.linalg.inv(j_w.T @ j_w)
    except np.linalg.LinAlgError as exc:
        raise RefusalError("Parameters are not determined by the marks (singular Jacobian).") from exc

    dof = max(1.0, float(np.sum(w_rob)) - float(len(x_hat)))
    s_px = math.sqrt(float(np.sum(w_rob * (r_vec ** 2))) / dof)

    def _pm_from_var(var_1px: float, label: str) -> float:
        std_1px = math.sqrt(max(float(var_1px), 0.0))
        if std_1px > STD_1PX_REFUSAL_IN:
            raise RefusalError(
                f"Parameter '{label}' is not determined by the marks (1-px sensitivity {std_1px:.1f}\")."
            )
        return round(2.0 * s_px * std_1px, 2)

    # Extract fitted values & pm
    if ceil_idx is not None:
        ceil_pm = _pm_from_var(cov_1px[ceil_idx, ceil_idx], "ceiling")
        ceiling_out = {"value": round(c_h, 2), "source": "fitted", "pm": ceil_pm}
    else:
        ceiling_out = {"value": float(spec["ceil_val"]), "source": "taped"}

    # Wall covariance: N_F @ Cov_alpha @ N_F.T
    if closure.dof > 0:
        cov_alpha = cov_1px[alpha_slice, alpha_slice]
        cov_free_walls = closure.null_basis @ cov_alpha @ closure.null_basis.T
        free_var_map = {
            wi: float(cov_free_walls[k, k]) for k, wi in enumerate(closure.free_indices)
        }
    else:
        free_var_map = {}

    walls_out: list[dict[str, Any]] = []
    for wi, wid in enumerate(spec["wall_ids"]):
        if wi in spec["taped_walls"]:
            walls_out.append({"id": wid, "length": {"value": spec["taped_walls"][wi], "source": "taped"}})
        else:
            var_w = free_var_map.get(wi, 0.0)
            pm_w = _pm_from_var(var_w, f"wall.{wid}.length")
            walls_out.append({"id": wid, "length": {"value": round(float(ls[wi]), 2), "source": "fitted", "pm": pm_w}})

    openings_out: list[dict[str, Any]] = []
    for op in spec["openings"]:
        oid = op["id"]
        ov = ops[oid]
        pm_op: dict[str, float] = {}
        all_taped = True
        for fk in ("at", "width", "height", "z"):
            if not op["fields"][fk][0]:
                all_taped = False
                idx = opening_param_idx[(oid, fk)]
                pm_op[fk] = _pm_from_var(cov_1px[idx, idx], f"opening.{oid}.{fk}")
        openings_out.append(
            {
                "id": oid,
                "at": float(op["fields"]["at"][1]) if op["fields"]["at"][0] else round(ov["at"], 2),
                "width": float(op["fields"]["width"][1]) if op["fields"]["width"][0] else round(ov["width"], 2),
                "height": float(op["fields"]["height"][1]) if op["fields"]["height"][0] else round(ov["height"], 2),
                "z": float(op["fields"]["z"][1]) if op["fields"]["z"][0] else round(ov["z"], 2),
                "source": "taped" if all_taped else "fitted",
                "pm": pm_op,
            }
        )

    things_out: list[dict[str, Any]] = []
    for th in spec["things"]:
        tid = th["id"]
        tv = ths[tid]
        pm_th: dict[str, Any] = {}
        all_taped = True
        for fk in ("at", "z"):
            if not th["fields"][fk][0]:
                all_taped = False
                idx = thing_param_idx[(tid, fk)]
                pm_th[fk] = _pm_from_var(cov_1px[idx, idx], f"thing.{tid}.{fk}")
        if not th["is_outlet"]:
            pm_size: list[float] = []
            any_size_fitted = False
            for idx_s, sk in enumerate(("w", "d", "h")):
                if not th["fields"][sk][0]:
                    all_taped = False
                    any_size_fitted = True
                    pidx = thing_param_idx[(tid, sk)]
                    pm_size.append(_pm_from_var(cov_1px[pidx, pidx], f"thing.{tid}.size[{idx_s}]"))
                else:
                    pm_size.append(0.0)
            if any_size_fitted:
                pm_th["size"] = pm_size
        things_out.append(
            {
                "id": tid,
                "at": float(th["fields"]["at"][1]) if th["fields"]["at"][0] else round(tv["at"], 2),
                "z": float(th["fields"]["z"][1]) if th["fields"]["z"][0] else round(tv["z"], 2),
                "size": [
                    float(th["fields"][sk][1]) if th["fields"][sk][0] else round(tv["size"][idx_s], 2)
                    for idx_s, sk in enumerate(("w", "d", "h"))
                ],
                "source": "taped" if all_taped else "fitted",
                "pm": pm_th,
            }
        )

    cameras_out: list[dict[str, Any]] = []
    for pi, photo in enumerate(obs["photos"]):
        cp = x_hat[cam_slices[pi]]
        w_px, h_px = photo["size"]
        f_px = float(cp[6])
        yaw_deg = math.degrees((float(cp[3]) + math.pi) % (2 * math.pi) - math.pi)
        cameras_out.append(
            {
                "id": photo["id"],
                "file": photo["file"],
                "size": [w_px, h_px],
                "eye": [round(float(cp[0]), 2), round(float(cp[1]), 2), round(float(cp[2]), 2)],
                "yaw": round(yaw_deg, 3),
                "pitch": round(math.degrees(float(cp[4])), 3),
                "roll": round(math.degrees(float(cp[5])), 3),
                "focal_px": round(f_px, 2),
                "focal_mm_eq": round(focal_px_to_mm_eq(f_px, w_px, h_px), 3),
            }
        )

    mark_errors.sort(key=lambda item: item["error_1500_px"], reverse=True)
    return SolveResult(
        ceiling=ceiling_out,
        walls=walls_out,
        openings=openings_out,
        things=things_out,
        cameras=cameras_out,
        mark_errors=mark_errors,
        residual_scale_px=round(s_px, 3),
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Room Studio bundle-adjustment solver")
    parser.add_argument("observations", type=Path, help="Path to observations.json")
    parser.add_argument("--room", type=Path, default=None, help="Path to seed/taped room.json")
    parser.add_argument("--out-room", type=Path, default=None, help="Path to write merged room.json")
    parser.add_argument("--proof-dir", type=Path, default=None, help="Directory to write proof images and worst_marks.json")
    args = parser.parse_args(argv)

    from .merge import merge_room
    from .proof import render_proof

    obs = load_observations(args.observations)
    room_in = json.loads(args.room.read_text(encoding="utf-8")) if args.room else obs.get("room")
    if room_in is None:
        raise SystemExit("Provide --room or embed 'room' in observations.json")

    result = solve_room(obs, room_in, base_dir=args.observations.parent)
    merged = merge_room(room_in, result)
    if args.out_room:
        args.out_room.parent.mkdir(parents=True, exist_ok=True)
        args.out_room.write_text(json.dumps(merged, indent=2) + "\n", encoding="utf-8")
    if args.proof_dir:
        render_proof(obs, merged, args.proof_dir, base_dir=args.observations.parent)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
