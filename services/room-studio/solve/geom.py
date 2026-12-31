"""3D room geometry, polygon closure, and right-handed pinhole camera projection."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

import numpy as np

# Camera baseline orientation when yaw=0, pitch=0, roll=0:
# +X_cam = right = (0, -1, 0), +Y_cam = down = (0, 0, -1), +Z_cam = forward = (1, 0, 0).
_R0 = np.array(
    [
        [0.0, -1.0, 0.0],
        [0.0, 0.0, -1.0],
        [1.0, 0.0, 0.0],
    ],
    dtype=float,
)


def _rot_x(a: float) -> np.ndarray:
    c, s = math.cos(a), math.sin(a)
    return np.array([[1.0, 0.0, 0.0], [0.0, c, -s], [0.0, s, c]], dtype=float)


def _rot_z(a: float) -> np.ndarray:
    c, s = math.cos(a), math.sin(a)
    return np.array([[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]], dtype=float)


def camera_rotation_matrix(yaw: float, pitch: float, roll: float) -> np.ndarray:
    """Return R_world_to_cam (3x3) for Euler angles in radians.

    yaw: CCW around world +Z (0 looks +X, pi/2 looks +Y).
    pitch: positive tilts optical axis up toward world +Z.
    roll: positive tilts right side of frame down.
    """
    r_c2w = _rot_z(yaw) @ _R0.T @ _rot_x(pitch) @ _rot_z(roll)
    return r_c2w.T


def rotation_matrix_to_euler(r_world_to_cam: np.ndarray) -> tuple[float, float, float]:
    """Extract (yaw, pitch, roll) in radians from R_world_to_cam."""
    r_c2w = r_world_to_cam.T
    fwd = r_c2w[:, 2]
    yaw = math.atan2(float(fwd[1]), float(fwd[0]))
    pitch = math.asin(max(-0.999999, min(0.999999, float(fwd[2]))))
    r_no_roll = _rot_z(yaw) @ _R0.T @ _rot_x(pitch)
    r_roll = r_no_roll.T @ r_c2w
    roll = math.atan2(float(r_roll[1, 0]), float(r_roll[0, 0]))
    return yaw, pitch, roll


def project_point(
    pt3d: np.ndarray,
    cam_pos: np.ndarray,
    r_w2c: np.ndarray,
    focal_px: float,
    width: int,
    height: int,
) -> tuple[np.ndarray, float]:
    """Project a 3D world point to (pixel_xy, depth_z_cam)."""
    p_cam = r_w2c @ (pt3d - cam_pos)
    z = float(p_cam[2])
    z_safe = z if abs(z) > 1e-6 else (1e-6 if z >= 0 else -1e-6)
    cx = width * 0.5
    cy = height * 0.5
    u = cx + focal_px * (p_cam[0] / z_safe)
    v = cy + focal_px * (p_cam[1] / z_safe)
    return np.array([u, v], dtype=float), z


def project_segment(
    p_a: np.ndarray,
    p_b: np.ndarray,
    cam_pos: np.ndarray,
    r_w2c: np.ndarray,
    focal_px: float,
    width: int,
    height: int,
    z_near: float = 1.0,
) -> tuple[np.ndarray, np.ndarray] | None:
    """Clip a 3D segment to z_cam >= z_near and project both endpoints."""
    ca = r_w2c @ (p_a - cam_pos)
    cb = r_w2c @ (p_b - cam_pos)
    za, zb = float(ca[2]), float(cb[2])
    if za < z_near and zb < z_near:
        return None
    if za < z_near:
        t = (z_near - za) / (zb - za)
        ca = ca + t * (cb - ca)
    elif zb < z_near:
        t = (z_near - zb) / (za - zb)
        cb = cb + t * (ca - cb)
    cx, cy = width * 0.5, height * 0.5
    ua = np.array([cx + focal_px * ca[0] / ca[2], cy + focal_px * ca[1] / ca[2]], dtype=float)
    ub = np.array([cx + focal_px * cb[0] / cb[2], cy + focal_px * cb[1] / cb[2]], dtype=float)
    return ua, ub


def wall_directions(turns_deg: list[float]) -> tuple[np.ndarray, np.ndarray]:
    """Compute 2D unit tangents (N, 2) and inward left normals (N, 2) from wall turns."""
    n = len(turns_deg)
    dirs = np.zeros((n, 2), dtype=float)
    normals = np.zeros((n, 2), dtype=float)
    theta = 0.0
    for i in range(n):
        dx, dy = math.cos(theta), math.sin(theta)
        dirs[i] = (dx, dy)
        normals[i] = (-dy, dx)
        theta += math.radians(turns_deg[i])
    return dirs, normals


@dataclass
class WallClosure:
    """Linear parameterization L_free = L_part + null_basis @ alpha for closed polygons."""

    free_indices: list[int]
    taped_indices: list[int]
    taped_lengths: np.ndarray
    dirs: np.ndarray
    normals: np.ndarray
    l_part: np.ndarray
    null_basis: np.ndarray  # shape (len(free_indices), k)

    @property
    def n_walls(self) -> int:
        return len(self.dirs)

    @property
    def dof(self) -> int:
        return int(self.null_basis.shape[1])

    def lengths_from_alpha(self, alpha: np.ndarray) -> np.ndarray:
        lengths = np.zeros(self.n_walls, dtype=float)
        for idx, val in zip(self.taped_indices, self.taped_lengths):
            lengths[idx] = val
        if self.free_indices:
            l_free = self.l_part + self.null_basis @ alpha
            for idx, val in zip(self.free_indices, l_free):
                lengths[idx] = val
        return lengths

    def alpha_from_lengths(self, lengths: np.ndarray) -> np.ndarray:
        if self.dof == 0:
            return np.zeros(0, dtype=float)
        l_free = np.array([lengths[i] for i in self.free_indices], dtype=float)
        return self.null_basis.T @ (l_free - self.l_part)


def build_wall_closure(
    turns_deg: list[float],
    taped_map: dict[int, float],
    default_lengths: list[float] | None = None,
) -> WallClosure:
    """Build exact closure parameterization keeping taped wall lengths fixed."""
    n = len(turns_deg)
    dirs, normals = wall_directions(turns_deg)
    taped_indices = sorted(taped_map.keys())
    free_indices = [i for i in range(n) if i not in taped_map]
    taped_lengths = np.array([taped_map[i] for i in taped_indices], dtype=float)

    if not free_indices:
        return WallClosure(
            free_indices=[],
            taped_indices=taped_indices,
            taped_lengths=taped_lengths,
            dirs=dirs,
            normals=normals,
            l_part=np.zeros(0, dtype=float),
            null_basis=np.zeros((0, 0), dtype=float),
        )

    d_taped = dirs[taped_indices].T if taped_indices else np.zeros((2, 0), dtype=float)
    d_free = dirs[free_indices].T  # shape (2, m)
    rhs = -(d_taped @ taped_lengths) if taped_indices else np.zeros(2, dtype=float)

    u, s, vt = np.linalg.svd(d_free, full_matrices=True)
    rank = int(np.sum(s > 1e-8))
    null_basis = vt[rank:].T  # shape (m, m - rank)

    # Particular solution near positive default lengths
    if default_lengths is not None:
        l_seed = np.array([default_lengths[i] for i in free_indices], dtype=float)
    else:
        mean_t = float(np.mean(taped_lengths)) if len(taped_lengths) else 100.0
        l_seed = np.full(len(free_indices), max(mean_t, 60.0), dtype=float)

    # Project l_seed onto D_free @ L_free = rhs
    d_pinv = np.linalg.pinv(d_free, rcond=1e-8)
    l_part = l_seed - d_pinv @ (d_free @ l_seed - rhs)
    # If any entry ended up non-positive and nullspace exists, shift slightly toward positive
    if np.any(l_part <= 10.0) and null_basis.shape[1] > 0:
        # Find alpha minimizing ||l_part + N @ alpha - l_seed||^2 subject to positive bias
        target = np.maximum(l_seed, 60.0)
        alpha_shift, *_ = np.linalg.lstsq(null_basis, target - l_part, rcond=None)
        l_part = l_part + null_basis @ alpha_shift

    return WallClosure(
        free_indices=free_indices,
        taped_indices=taped_indices,
        taped_lengths=taped_lengths,
        dirs=dirs,
        normals=normals,
        l_part=l_part,
        null_basis=null_basis,
    )


def wall_corners_2d(lengths: np.ndarray, dirs: np.ndarray) -> np.ndarray:
    """Compute 2D floor corner coordinates (N, 2), starting at (0, 0)."""
    n = len(lengths)
    corners = np.zeros((n, 2), dtype=float)
    for i in range(1, n):
        corners[i] = corners[i - 1] + lengths[i - 1] * dirs[i - 1]
    # If slight closure mismatch from over-constrained taped walls, distribute smoothly
    end_pt = corners[-1] + lengths[-1] * dirs[-1]
    err = float(np.linalg.norm(end_pt))
    if err > 1e-6 and n > 1:
        for i in range(1, n):
            corners[i] -= (i / n) * end_pt
    return corners


def wall_point_3d(
    wall_idx: int,
    u_along: float,
    v_into_room: float,
    z_up: float,
    corners_2d: np.ndarray,
    dirs: np.ndarray,
    normals: np.ndarray,
) -> np.ndarray:
    """Convert wall-local (u, v, z) to world 3D (x, y, z) in inches."""
    xy = corners_2d[wall_idx] + u_along * dirs[wall_idx] + v_into_room * normals[wall_idx]
    return np.array([xy[0], xy[1], z_up], dtype=float)


def room_feature_lookup(
    ceiling_h: float,
    lengths: np.ndarray,
    dirs: np.ndarray,
    normals: np.ndarray,
    wall_id_to_idx: dict[str, int],
    openings: dict[str, dict[str, Any]],
    things: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """Precompute room corners and helper accessors for 3D feature evaluation."""
    corners = wall_corners_2d(lengths, dirs)
    n = len(lengths)

    def get_point(ref: dict[str, Any]) -> np.ndarray:
        rt = ref["type"]
        if rt == "corner":
            wi = wall_id_to_idx[ref["wall"]]
            if ref["end"] == "end":
                wi = (wi + 1) % n
            z = 0.0 if ref["level"] == "floor" else ceiling_h
            return np.array([corners[wi, 0], corners[wi, 1], z], dtype=float)

        if rt == "opening_corner":
            op = openings[ref["id"]]
            wi = wall_id_to_idx[op["wall"]]
            at, w, h, z0 = op["at"], op["width"], op["height"], op["z"]
            c = ref["corner"]
            u = at if c.endswith("start") else at + w
            z = z0 if c.startswith("bottom") else z0 + h
            return wall_point_3d(wi, u, 0.0, z, corners, dirs, normals)

        if rt == "thing_corner":
            th = things[ref["id"]]
            wi = wall_id_to_idx[th["wall"]]
            at, z0 = th["at"], th["z"]
            sw, sd, sh = th["size"]
            u_side, v_side, z_side = ref["corner"].split("_")
            u = at if u_side == "start" else at + sw
            v = 0.0 if v_side == "wall" else sd
            z = z0 if z_side == "bottom" else z0 + sh
            return wall_point_3d(wi, u, v, z, corners, dirs, normals)

        raise ValueError(f"Not a point ref: {rt!r}")

    def get_segment(ref: dict[str, Any]) -> tuple[np.ndarray, np.ndarray]:
        rt = ref["type"]
        if rt == "wall_edge":
            wi = wall_id_to_idx[ref["wall"]]
            wj = (wi + 1) % n
            edge = ref["edge"]
            c_i, c_j = corners[wi], corners[wj]
            if edge == "floor":
                return np.array([c_i[0], c_i[1], 0.0]), np.array([c_j[0], c_j[1], 0.0])
            if edge == "ceiling":
                return np.array([c_i[0], c_i[1], ceiling_h]), np.array([c_j[0], c_j[1], ceiling_h])
            if edge == "start":
                return np.array([c_i[0], c_i[1], 0.0]), np.array([c_i[0], c_i[1], ceiling_h])
            return np.array([c_j[0], c_j[1], 0.0]), np.array([c_j[0], c_j[1], ceiling_h])

        if rt == "opening_edge":
            op = openings[ref["id"]]
            wi = wall_id_to_idx[op["wall"]]
            at, w, h, z0 = op["at"], op["width"], op["height"], op["z"]
            edge = ref["edge"]
            if edge == "bottom":
                p1, p2 = (at, z0), (at + w, z0)
            elif edge == "top":
                p1, p2 = (at, z0 + h), (at + w, z0 + h)
            elif edge == "start":
                p1, p2 = (at, z0), (at, z0 + h)
            else:
                p1, p2 = (at + w, z0), (at + w, z0 + h)
            return (
                wall_point_3d(wi, p1[0], 0.0, p1[1], corners, dirs, normals),
                wall_point_3d(wi, p2[0], 0.0, p2[1], corners, dirs, normals),
            )

        raise ValueError(f"Not a segment ref: {rt!r}")

    def get_outlet_corners(ref: dict[str, Any]) -> list[np.ndarray]:
        th = things[ref["id"]]
        wi = wall_id_to_idx[th["wall"]]
        at, z0 = th["at"], th["z"]
        sw, sd, sh = th["size"]
        return [
            wall_point_3d(wi, at, sd, z0, corners, dirs, normals),
            wall_point_3d(wi, at + sw, sd, z0, corners, dirs, normals),
            wall_point_3d(wi, at + sw, sd, z0 + sh, corners, dirs, normals),
            wall_point_3d(wi, at, sd, z0 + sh, corners, dirs, normals),
        ]

    return {
        "corners": corners,
        "get_point": get_point,
        "get_segment": get_segment,
        "get_outlet_corners": get_outlet_corners,
    }
