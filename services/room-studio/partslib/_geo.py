"""Shared Blender geometry and material helpers for Room Studio parts and finishes.

Imported lazily inside build functions so partslib metadata and schema checks
run without ``bpy``.
"""
from __future__ import annotations

import math
from typing import Sequence

import bmesh
import bpy
import numpy as np
from mathutils import Matrix, Vector, noise


def hex_to_linear(hex_str: str) -> tuple[float, float, float]:
    """Convert ``#rrggbb`` sRGB hex color to linear RGB."""
    s = hex_str.lstrip("#")
    out = []
    for i in (0, 2, 4):
        c = int(s[i : i + 2], 16) / 255.0
        out.append(((c + 0.055) / 1.055) ** 2.4 if c > 0.04045 else c / 12.92)
    return (out[0], out[1], out[2])


def link(obj, group: list | None = None):
    bpy.context.scene.collection.objects.link(obj)
    if group is not None:
        group.append(obj)
    return obj


def mat(name: str, color: tuple[float, float, float], r: float = 0.45, metal: float = 0.0, coat: float = 0.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = (*color, 1.0)
    b.inputs["Roughness"].default_value = r
    b.inputs["Metallic"].default_value = metal
    b.inputs["Coat Weight"].default_value = coat
    return m


def bumpy(m, scale: float, dist: float, strength: float = 0.6, detail: float = 3.0):
    nt = m.node_tree
    nodes = nt.nodes
    g = nodes.new("ShaderNodeTexCoord")
    t = nodes.new("ShaderNodeTexNoise")
    t.inputs["Scale"].default_value = scale
    t.inputs["Detail"].default_value = detail
    b = nodes.new("ShaderNodeBump")
    b.inputs["Strength"].default_value = strength
    b.inputs["Distance"].default_value = dist
    nt.links.new(g.outputs["Object"], t.inputs["Vector"])
    nt.links.new(t.outputs[0], b.inputs["Height"])
    nt.links.new(b.outputs[0], nodes["Principled BSDF"].inputs["Normal"])
    return m


_PALETTE_CACHE: dict[str, bpy.types.Material] | None = None
_PALETTE_NAMES: dict[str, str] = {}


def _mat_alive(name: str, m: bpy.types.Material) -> bool:
    try:
        return bpy.data.materials.get(name) == m
    except ReferenceError:
        return False


def get_palette() -> dict[str, bpy.types.Material]:
    """Build or reuse standard materials on the current Blender scene."""
    global _PALETTE_CACHE, _PALETTE_NAMES
    if _PALETTE_CACHE is not None and all(
        _mat_alive(_PALETTE_NAMES[k], m) for k, m in _PALETTE_CACHE.items()
    ):
        return _PALETTE_CACHE

    pal = {
        "paint": mat("rs_paint", (0.395, 0.375, 0.36), 0.42),
        "black": mat("rs_black", (0.006, 0.006, 0.006), 0.45),
        "white": mat("rs_white", (0.74, 0.73, 0.71), 0.30),
        "trim": mat("rs_trim", (0.74, 0.72, 0.68), 0.35),
        "steel": mat("rs_steel", (0.62, 0.60, 0.57), 0.28, 1.0),
        "chrome": mat("rs_chrome", (0.75, 0.75, 0.75), 0.12, 1.0),
        "enamel": mat("rs_enamel", (0.76, 0.76, 0.75), 0.16, 0.0, 0.3),
        "glass": mat("rs_glass", (0.008, 0.008, 0.009), 0.06),
        "dark": mat("rs_dark", (0.03, 0.03, 0.032), 0.30),
        "grey": mat("rs_grey", (0.12, 0.12, 0.125), 0.40),
        "toe": mat("rs_toe", (0.03, 0.03, 0.03), 0.80),
        "hole": mat("rs_hole", (0.01, 0.01, 0.01), 0.90),
        "rim": mat("rs_rim", (0.35, 0.35, 0.36), 0.30, 1.0),
        "lite": mat("rs_lite", (0.50, 0.50, 0.50), 0.60),
        "amber": mat("rs_amber", (0.10, 0.028, 0.006), 0.12, 0.0, 0.5),
        "label": mat("rs_label", (0.62, 0.56, 0.46), 0.70),
        "felt": bumpy(mat("rs_felt", (0.105, 0.107, 0.112), 0.95), 6.0, 0.05),
        "mesh": bumpy(mat("rs_mesh", (0.022, 0.022, 0.024), 0.80), 9.0, 0.06),
        "linen": bumpy(mat("rs_linen", (0.50, 0.455, 0.385), 0.95), 6.0, 0.05),
        "cloth": mat("rs_cloth", (0.42, 0.385, 0.35), 0.95),
        "maple": mat("rs_maple", (0.50, 0.36, 0.21), 0.50),
        "oak": make_oak(),
    }
    blue = mat("rs_blue", (0.01, 0.08, 0.40), 0.30)
    b_node = blue.node_tree.nodes["Principled BSDF"]
    b_node.inputs["Emission Color"].default_value = (0.03, 0.28, 1.0, 1.0)
    b_node.inputs["Emission Strength"].default_value = 0.9
    pal["blue"] = blue
    _PALETTE_CACHE = pal
    _PALETTE_NAMES = {k: m.name for k, m in pal.items()}
    return pal


def make_image(name: str, arr: np.ndarray):
    a = np.asarray(arr, np.float32)
    if a.ndim == 2:
        a = np.dstack([a] * 3)
    img = bpy.data.images.new(name, a.shape[1], a.shape[0], float_buffer=True)
    img.colorspace_settings.name = "Non-Color"
    img.pixels = np.dstack([a, np.ones(a.shape[:2], np.float32)]).astype(np.float32).ravel()
    return img


def mapped_local(m, img, ax_u: str, ax_v: str, sx: float, sy: float, z0: float = 0.0, interp: str = "Linear"):
    """Map an image texture onto object-local axes (inches)."""
    nt = m.node_tree
    nodes = nt.nodes
    g = nodes.new("ShaderNodeTexCoord")
    sep = nodes.new("ShaderNodeSeparateXYZ")
    comb = nodes.new("ShaderNodeCombineXYZ")
    nt.links.new(g.outputs["Object"], sep.inputs[0])
    tex = nodes.new("ShaderNodeTexImage")
    tex.image = img
    tex.interpolation = interp
    for i, (ax, scale, off) in enumerate(((ax_u, sx, 0.0), (ax_v, sy, z0))):
        src = sep.outputs[ax]
        if off != 0.0:
            sub = nodes.new("ShaderNodeMath")
            sub.operation = "SUBTRACT"
            sub.inputs[1].default_value = off
            nt.links.new(src, sub.inputs[0])
            src = sub.outputs[0]
        div = nodes.new("ShaderNodeMath")
        div.operation = "DIVIDE"
        div.inputs[1].default_value = scale
        nt.links.new(src, div.inputs[0])
        nt.links.new(div.outputs[0], comb.inputs[i])
    nt.links.new(comb.outputs[0], tex.inputs[0])
    return tex


def make_oak():
    """Butcher block: 1.5-inch staves along local X (u), with stave joints across Y (v)."""
    rg = np.random.default_rng(4)
    n = 1024
    im = np.zeros((n, n, 3), np.float32)
    grain = rg.normal(0, 1, (n, n))
    k = np.exp(-np.linspace(-3, 3, 161) ** 2 / 2)
    k /= k.sum()
    grain = np.apply_along_axis(lambda r: np.convolve(np.r_[r[-80:], r, r[:80]], k, "valid"), 1, grain)
    grain /= grain.std()
    for a in range(0, n, 48):
        x = int(rg.integers(0, 300))
        for b in [0] + list(range(x + 200, n - 150, int(rg.integers(380, 520)))):
            im[a : a + 48, b:] = np.array([0.47, 0.27, 0.125]) * rg.uniform(0.82, 1.16)
        im[a : a + 1] *= 0.72
    im *= (1.0 + 0.055 * grain)[..., None]
    t = make_image("rs_oak_img", np.clip(im, 0.01, 1.0))
    m = mat("rs_oak", (0.5, 0.3, 0.15), 0.38)
    nt = m.node_tree
    nodes = nt.nodes
    g = nodes.new("ShaderNodeTexCoord")
    sp = nodes.new("ShaderNodeSeparateXYZ")
    ad = nodes.new("ShaderNodeMath")
    ad.operation = "ADD"
    cb = nodes.new("ShaderNodeCombineXYZ")
    mp = nodes.new("ShaderNodeVectorMath")
    mp.operation = "SCALE"
    mp.inputs["Scale"].default_value = 1.0 / 32.0
    ti = nodes.new("ShaderNodeTexImage")
    ti.image = t
    for src, dst in (
        (g.outputs["Object"], sp.inputs[0]),
        (sp.outputs["X"], ad.inputs[0]),
        (sp.outputs["Z"], ad.inputs[1]),
        (ad.outputs[0], cb.inputs[0]),
        (sp.outputs["Y"], cb.inputs[1]),
        (cb.outputs[0], mp.inputs[0]),
        (mp.outputs[0], ti.inputs[0]),
        (ti.outputs[0], nodes["Principled BSDF"].inputs["Base Color"]),
    ):
        nt.links.new(src, dst)
    return m


def rect(a: float, b: float, c: float, d: float) -> list[tuple[float, float]]:
    return [(a, c), (b, c), (b, d), (a, d)]


def prism(pts: Sequence[tuple[float, float]], z0: float, z1: float, m, bev: float = 0.0,
          M: Matrix | None = None, group: list | None = None):
    n = len(pts)
    me = bpy.data.meshes.new("p")
    me.from_pydata(
        [(x, y, z0) for x, y in pts] + [(x, y, z1) for x, y in pts],
        [],
        [tuple(range(n))[::-1], tuple(range(n, 2 * n))]
        + [(i, (i + 1) % n, n + (i + 1) % n, n + i) for i in range(n)],
    )
    o = bpy.data.objects.new("p", me)
    link(o, group)
    o.data.materials.append(m)
    if M is not None:
        o.matrix_world = M
    if bev:
        b = o.modifiers.new("b", "BEVEL")
        b.width = bev
        b.segments = 2
    return o


def box(u0: float, u1: float, v0: float, v1: float, z0: float, z1: float, m, bev: float = 0.0,
        M: Matrix | None = None, group: list | None = None):
    return prism(rect(u0, u1, v0, v1), z0, z1, m, bev, M, group)


def tube(pts: Sequence[tuple[float, float, float]], r: float, m, res: int = 10,
         M: Matrix | None = None, group: list | None = None):
    c = bpy.data.curves.new("t", "CURVE")
    c.dimensions = "3D"
    c.bevel_depth = r
    c.bevel_resolution = 6
    c.use_fill_caps = True
    s = c.splines.new("NURBS" if len(pts) > 2 else "POLY")
    s.points.add(len(pts) - 1)
    s.use_endpoint_u = True
    s.order_u = min(4, len(pts))
    s.resolution_u = res
    for q, p in zip(s.points, pts):
        q.co = (*p, 1.0)
    o = bpy.data.objects.new("t", c)
    link(o, group)
    c.materials.append(m)
    if M is not None:
        o.matrix_world = M
    return o


def disc(c: tuple[float, float, float], r: float, h: float, m, axis: str | tuple[float, float, float] = "Z",
         bev: float = 0.05, n: int = 48, M: Matrix | None = None, group: list | None = None):
    o = prism(
        [(r * math.cos(2 * math.pi * i / n), r * math.sin(2 * math.pi * i / n)) for i in range(n)],
        0.0, h, m, bev, group=group,
    )
    d = Vector(axis) if not isinstance(axis, str) else {
        "X": Vector((1, 0, 0)),
        "Y": Vector((0, 1, 0)),
        "Z": Vector((0, 0, 1)),
    }[axis]
    local_m = Matrix.Translation(c) @ d.to_track_quat("Z", "Y").to_matrix().to_4x4()
    o.matrix_world = (M @ local_m) if M is not None else local_m
    return o


def side(pts_vz: Sequence[tuple[float, float]], u0: float, u1: float, m, bev: float = 0.0,
         M: Matrix | None = None, group: list | None = None):
    """Extrude a 2D (v, z) profile along u in [u0, u1]."""
    n = len(pts_vz)
    me = bpy.data.meshes.new("s")
    me.from_pydata(
        [(u, v, z) for u in (u0, u1) for v, z in pts_vz],
        [],
        [tuple(range(n)), tuple(range(n, 2 * n))[::-1]]
        + [(i, n + i, n + (i + 1) % n, (i + 1) % n) for i in range(n)],
    )
    o = bpy.data.objects.new("s", me)
    link(o, group)
    me.materials.append(m)
    if M is not None:
        o.matrix_world = M
    if bev:
        b = o.modifiers.new("b", "BEVEL")
        b.width = bev
        b.segments = 4
        b.limit_method = "ANGLE"
        for f in me.polygons:
            f.use_smooth = True
        o.modifiers.new("n", "WEIGHTED_NORMAL")
    return o


def tub(u0: float, u1: float, v0: float, v1: float, z0: float, z1: float, m,
        lip: float = 1.1, deck: float = 0.0, taper: float = 2.0,
        M: Matrix | None = None, group: list | None = None):
    bm = bmesh.new()
    def ring(a, b, c, d, z):
        return [bm.verts.new(p) for p in ((a, c, z), (b, c, z), (b, d, z), (a, d, z))]

    t = taper
    R = [
        ring(u0 + t, u1 - t, v0 + t, v1 - t, z0),
        ring(u0 + 0.7, u1 - 0.7, v0 + 0.7, v1 - 0.7, z1 - 2.0),
        ring(u0 + 0.6, u1 - 0.6, v0 + 0.6, v1 - 0.6, z1 - 1.2),
        ring(u0, u1, v0, v1, z1 - 1.2),
        ring(u0, u1, v0, v1, z1),
        ring(u0 + lip, u1 - lip, v0 + lip + deck, v1 - lip, z1),
        ring(u0 + lip + 0.5, u1 - lip - 0.5, v0 + lip + deck + 0.5, v1 - lip - 0.5, z1 - 2.0),
        ring(u0 + t + 1.0, u1 - t - 1.0, v0 + t + deck + 0.5, v1 - t - 1.0, z0 + 0.6),
    ]
    for a, b in zip(R, R[1:]):
        for i in range(4):
            bm.faces.new((a[i], a[(i + 1) % 4], b[(i + 1) % 4], b[i]))
    bm.faces.new(R[0][::-1])
    bm.faces.new(R[-1])
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    me = bpy.data.meshes.new("tub")
    bm.to_mesh(me)
    bm.free()
    o = bpy.data.objects.new("tub", me)
    link(o, group)
    me.materials.append(m)
    if M is not None:
        o.matrix_world = M
    b = o.modifiers.new("b", "BEVEL")
    b.width = 0.35
    b.segments = 4
    b.limit_method = "ANGLE"
    for f in me.polygons:
        f.use_smooth = True
    return o


def _wave(p: Vector) -> Vector:
    """Smooth noise vector. Not noise.noise_vector: that one gives other numbers in every run of Blender."""
    return Vector([noise.noise(p + Vector((d, -d, 2.0 * d))) for d in (0.0, 31.4, 67.8)])


def soft(c: tuple[float, float, float], size: tuple[float, float, float], m,
         wave: float = 0.25, taper: float = 0.0, p: float = 1.0, seed: float = 0.0,
         open_top: bool | str = False, M: Matrix | None = None, group: list | None = None):
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=2.0)
    bmesh.ops.subdivide_edges(bm, edges=bm.edges[:], cuts=20, use_grid_fill=True)
    if open_top:
        bmesh.ops.delete(
            bm,
            geom=[
                f for f in bm.faces
                if f.calc_center_median().z > 0.99 or (open_top == "ring" and f.calc_center_median().z < -0.99)
            ],
            context="FACES",
        )
    for v in bm.verts:
        q = v.co.copy()
        r = max((abs(q.x) ** p + abs(q.y) ** p + (0.0 if open_top else abs(q.z) ** p)) ** (1.0 / p), 1e-6) if p > 1 else 1.0
        q.x /= r
        q.y /= r
        q.z /= 1.0 if open_top else r
        k = 1.0 - taper * (1.0 - q.z) / 2.0
        w = Vector((q.x * size[0] * k / 2.0, q.y * size[1] * k / 2.0, q.z * size[2] / 2.0))
        n = _wave(w * 0.22 + Vector((seed, 0.0, seed * 3.0))) + 0.45 * _wave(w * 0.7 + Vector((0.0, seed, 0.0)))
        v.co = w + n * wave + Vector(c)
    me = bpy.data.meshes.new("soft")
    bm.to_mesh(me)
    bm.free()
    o = bpy.data.objects.new("soft", me)
    link(o, group)
    me.materials.append(m)
    if M is not None:
        o.matrix_world = M
    for f in me.polygons:
        f.use_smooth = True
    return o


def words(text: str, size: float, m, M: Matrix, group: list | None = None):
    """Create right-handed 3D text (no mirror flip)."""
    c = bpy.data.curves.new("w", "FONT")
    c.body = text
    c.size = size
    c.extrude = 0.02
    c.align_x = "CENTER"
    c.align_y = "CENTER"
    o = bpy.data.objects.new("w", c)
    link(o, group)
    c.materials.append(m)
    o.matrix_world = M
    return o


def shaker_door(M: Matrix, u0: float, u1: float, v0: float, v1: float, z0: float, z1: float,
                door_mat, knob_mat, knob_side: str = "l", group: list | None = None):
    """Shaker door in local (u, v, z) frame; v0..v1 is thickness, facing +v.

    knob_side: "l"/"r" = bottom corner (wall cabinets), "top_l"/"top_r" = top corner (floor cabinets), "center_top", "none"."""
    w = u1 - u0
    S, Rl, rec = min(1.7, w * 0.2), 1.6, 0.3
    q = [
        (u0, z0), (u1, z0), (u1, z1), (u0, z1),
        (u0 + S, z0 + Rl), (u1 - S, z0 + Rl), (u1 - S, z1 - Rl), (u0 + S, z1 - Rl),
    ]
    me = bpy.data.meshes.new("door")
    me.from_pydata(
        [(u, v, z) for v in (v0, v1) for u, z in q],
        [],
        [
            f
            for i in range(4)
            for j in [(i + 1) % 4]
            for f in (
                (8 + i, 8 + j, 12 + j, 12 + i),
                (j, i, 4 + i, 4 + j),
                (i, j, 8 + j, 8 + i),
                (4 + j, 4 + i, 12 + i, 12 + j),
            )
        ],
    )
    f = bpy.data.objects.new("door", me)
    link(f, group)
    me.materials.append(door_mat)
    f.matrix_world = M
    b = f.modifiers.new("b", "BEVEL")
    b.width = 0.07
    b.segments = 2
    box(u0 + S, u1 - S, v0, v1 - rec, z0 + Rl, z1 - Rl, door_mat, 0.0, M, group)
    if knob_side in ("l", "r", "top_l", "top_r"):
        k = u0 + S / 2 if knob_side.endswith("l") else u1 - S / 2
        kz = z1 - 1.25 if knob_side.startswith("top_") else z0 + 1.25
        box(k - 0.25, k + 0.25, v1, v1 + 0.6, kz - 0.25, kz + 0.25, knob_mat, 0.0, M, group)
        box(k - 0.42, k + 0.42, v1 + 0.6, v1 + 1.0, kz - 0.55, kz + 0.55, knob_mat, 0.1, M, group)
    elif knob_side == "center_top":
        k = (u0 + u1) / 2
        kz = (z0 + z1) / 2
        box(k - 0.25, k + 0.25, v1, v1 + 0.6, kz - 0.25, kz + 0.25, knob_mat, 0.0, M, group)
        box(k - 0.42, k + 0.42, v1 + 0.6, v1 + 1.0, kz - 0.42, kz + 0.42, knob_mat, 0.1, M, group)
    return f


def bracket(u: float, depth: float, z_top: float, black_mat, M: Matrix,
            v_drop: float = 10.0, group: list | None = None):
    """Black steel shelf/counter bracket along v at local u, extending below z_top."""
    box(u - 0.6, u + 0.6, 0.1, depth, z_top - 0.25, z_top, black_mat, 0.05, M, group)
    box(u - 0.6, u + 0.6, 0.1, 0.35, z_top - v_drop, z_top, black_mat, 0.05, M, group)
    a = Vector((0.0, 0.4, z_top - v_drop + 1.6))
    b = Vector((0.0, depth - 1.5, z_top - 0.3))
    e = b - a
    brace = box(-0.45, 0.45, 0.0, e.length, -0.12, 0.12, black_mat, 0.03, None, group)
    local_m = Matrix.Translation((u, a.y, a.z)) @ Matrix.Rotation(math.atan2(e.z, e.y), 4, "X")
    brace.matrix_world = M @ local_m


def wall_grid_rects(length: float, z0: float, z1: float,
                    openings: Sequence[tuple[float, float, float, float]]) -> list[tuple[float, float, float, float]]:
    """Partition wall (u, z) rectangle [0..length] x [z0..z1] around openings."""
    us = sorted({0.0, length} | {max(0.0, min(length, x)) for op in openings for x in (op[0], op[1])})
    zs = sorted({z0, z1} | {max(z0, min(z1, z)) for op in openings for z in (op[2], op[3])})
    out = []
    for i in range(len(us) - 1):
        u_a, u_b = us[i], us[i + 1]
        if u_b - u_a <= 1e-4:
            continue
        uc = 0.5 * (u_a + u_b)
        for j in range(len(zs) - 1):
            z_a, z_b = zs[j], zs[j + 1]
            if z_b - z_a <= 1e-4:
                continue
            zc = 0.5 * (z_a + z_b)
            if any(o_u0 <= uc <= o_u1 and o_z0 <= zc <= o_z1 for o_u0, o_u1, o_z0, o_z1 in openings):
                continue
            out.append((u_a, u_b, z_a, z_b))
    return out
