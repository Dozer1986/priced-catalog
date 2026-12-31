"""Surface finishes: paint, tile, shiplap, plank, and base moulding."""
from __future__ import annotations

import math

from partslib import register_finish


def _wall_matrix(wall):
    from mathutils import Matrix

    return Matrix((
        (wall.u[0], wall.v[0], 0.0, wall.start[0]),
        (wall.u[1], wall.v[1], 0.0, wall.start[1]),
        (0.0, 0.0, 1.0, 0.0),
        (0.0, 0.0, 0.0, 1.0),
    ))


@register_finish("paint")
def build_paint(color: str = "#cdbfa6", name: str = "paint"):
    from ._geo import bumpy, hex_to_linear, mat

    return bumpy(mat(name, hex_to_linear(color), 0.85), 1.1, 0.02, 0.35)


@register_finish("wall_paint")
def build_wall_paint(wall, openings, *, z_from: float, z_to: float, color: str = "#cdbfa6",
                     group: list | None = None):
    """A wall in a new color, for an option (`paint` is the material of the room as it is)."""
    from ._geo import box, wall_grid_rects

    m = build_paint(color, f"rs_wall_paint_{wall.id}_{color}")
    M = _wall_matrix(wall)
    return [box(u0, u1, 0.0, 0.05, za, zb, m, 0.0, M, group)
            for u0, u1, za, zb in wall_grid_rects(wall.length, z_from, z_to, openings)]


@register_finish("plank")
def build_plank(color: str = "#8a6b4d", name: str = "plank"):
    import numpy as np
    from ._geo import hex_to_linear, make_image, mapped_local, mat

    base_rgb = np.array(hex_to_linear(color), np.float32)
    rg = np.random.default_rng(11)
    px = 16
    w, h = 112 * px, 112 * px
    k = np.exp(-np.linspace(-3, 3, 241) ** 2 / 2)
    k /= k.sum()
    g = rg.normal(0, 1, (h, w))
    g = np.apply_along_axis(lambda r: np.convolve(np.r_[r[-120:], r, r[:120]], k, "valid"), 0, g)
    g /= g.std()
    s = np.exp(-np.linspace(-3, 3, 25) ** 2 / 2)
    s /= s.sum()
    b = np.apply_along_axis(lambda r: np.convolve(np.r_[r[-12:], r, r[:12]], s, "valid"), 1, g)
    b /= b.std()

    im = np.zeros((h, w, 3), np.float32)
    for i in range(16):
        x0 = i * 7 * px
        o = int(rg.integers(0, 48 * px))
        for j in range(-1, 4):
            a, e = max(0, o + j * 48 * px), min(h, o + (j + 1) * 48 * px)
            if e > a:
                im[a:e, x0 : x0 + 7 * px] = (
                    base_rgb * rg.uniform(0.78, 1.20) * np.array([1.0, rg.uniform(0.96, 1.04), rg.uniform(0.90, 1.10)])
                )
                im[a : a + 1, x0 : x0 + 7 * px] *= 0.45
        im[:, x0 : x0 + 1] *= 0.45
    im *= (1.0 + 0.10 * g + 0.13 * b)[..., None]
    im = np.clip(im, 0.01, 1.0)

    m = mat(name, tuple(float(c) for c in base_rgb), 0.42)
    nt = m.node_tree
    tex = mapped_local(m, make_image(f"{name}_planks", im), "X", "Y", 112.0, 112.0)
    nt.links.new(tex.outputs[0], nt.nodes["Principled BSDF"].inputs["Base Color"])
    return m


@register_finish("base")
def build_base(wall, openings, *, color: str = "#f0eee8", height: float = 3.25,
               casing_pad: float = 2.4, group: list | None = None):
    """Base moulding along a wall, stopping at floor-level openings (and their casing)."""
    from ._geo import box, hex_to_linear, mat

    m = mat("rs_base_trim", hex_to_linear(color), 0.35)
    M = _wall_matrix(wall)
    # Stop at openings whose bottom touches or intersects the baseboard zone
    cuts = sorted(
        (max(0.0, op[0] - casing_pad), min(wall.length, op[1] + casing_pad))
        for op in openings
        if op[2] < height
    )
    segs = []
    cur = 0.0
    for c0, c1 in cuts:
        if c0 - cur > 0.2:
            segs.append((cur, c0))
        cur = max(cur, c1)
    if wall.length - cur > 0.2:
        segs.append((cur, wall.length))

    objs = []
    body_h = max(0.5, height - 0.55)
    for u0, u1 in segs:
        objs.append(box(u0, u1, 0.0, 0.55, 0.0, body_h, m, 0.0, M, group))
        objs.append(box(u0, u1, 0.0, 0.30, body_h - 0.05, height, m, 0.08, M, group))
    return objs


@register_finish("tile")
def build_tile(wall, openings, *, z_from: float, z_to: float,
               tile: tuple[float, float] = (8.0, 2.5), color: str = "#f1efea",
               group: list | None = None):
    """Subway/rectangular tile slab in wall (u, v, z) coordinates with openings cut out."""
    import numpy as np
    from ._geo import box, hex_to_linear, make_image, mapped_local, mat, wall_grid_rects

    tw, th_in = float(tile[0]), float(tile[1])
    grout = 0.10
    step_u, step_z = tw + grout, th_in + grout
    h_span = max(z_to - z_from, 1.0)
    px = 24
    w_px = max(int(round(wall.length * px)), 8)
    h_px = max(int(round(h_span * px)), 8)

    rg = np.random.default_rng(7)
    v, u = np.mgrid[0:h_px, 0:w_px].astype(np.float32)
    tl, th = step_u * px, step_z * px
    r = (v // th).astype(int)
    uu = u + (r % 2) * (tl / 2.0)
    q = (uu // tl).astype(int)
    du = np.minimum(uu % tl, tl - uu % tl)
    dv = np.minimum(v % th, th - v % th)
    d = np.minimum(du, dv) - (grout * px) / 2.0
    e = np.clip(d / (0.07 * px), 0.0, 1.0)
    tone = rg.uniform(0.92, 1.05, (64, 64))
    tilt = rg.normal(0.0, 1.0, (64, 64, 2))
    a = tone[r % 64, q % 64]

    base_rgb = np.array(hex_to_linear(color), np.float32)
    grout_rgb = np.clip(base_rgb * 0.58, 0.05, 0.7)
    c = base_rgb * a[..., None]
    c = np.where((d > 0)[..., None], c, grout_rgb)
    H_ = np.where(
        d > 0,
        0.55 + 0.45 * np.sin(e * math.pi / 2.0)
        + 0.10 * ((uu % tl) / tl - 0.5) * tilt[r % 64, q % 64, 0]
        + 0.05 * ((v % th) / th - 0.5) * tilt[r % 64, q % 64, 1],
        0.0,
    ).astype(np.float32)
    R_ = np.where(d > 0, 0.09, 0.80).astype(np.float32)

    m = mat(f"rs_tile_{wall.id}", tuple(float(x) for x in base_rgb), 0.1)
    nt = m.node_tree
    nodes = nt.nodes
    bsdf = nodes["Principled BSDF"]
    tc = mapped_local(m, make_image(f"tile_c_{wall.id}", c), "X", "Z", wall.length, h_span, z_from)
    th_node = mapped_local(m, make_image(f"tile_h_{wall.id}", H_), "X", "Z", wall.length, h_span, z_from)
    tr = mapped_local(m, make_image(f"tile_r_{wall.id}", R_), "X", "Z", wall.length, h_span, z_from)

    b = nodes.new("ShaderNodeBump")
    b.inputs["Distance"].default_value = 0.09
    b.inputs["Strength"].default_value = 0.8
    no = nodes.new("ShaderNodeTexNoise")
    no.inputs["Scale"].default_value = 0.55
    g = nodes.new("ShaderNodeTexCoord")
    nt.links.new(g.outputs["Object"], no.inputs["Vector"])
    b0 = nodes.new("ShaderNodeBump")
    b0.inputs["Distance"].default_value = 0.05
    b0.inputs["Strength"].default_value = 0.5
    nt.links.new(no.outputs[0], b0.inputs["Height"])
    nt.links.new(b0.outputs[0], b.inputs["Normal"])
    nt.links.new(tc.outputs[0], bsdf.inputs["Base Color"])
    nt.links.new(th_node.outputs[0], b.inputs["Height"])
    nt.links.new(b.outputs[0], bsdf.inputs["Normal"])
    nt.links.new(tr.outputs[0], bsdf.inputs["Roughness"])

    M = _wall_matrix(wall)
    objs = []
    for u0, u1, za, zb in wall_grid_rects(wall.length, z_from, z_to, openings):
        objs.append(box(u0, u1, 0.0, 0.4, za, zb, m, 0.0, M, group))
    return objs


@register_finish("shiplap")
def build_shiplap(wall, openings, *, z_from: float, z_to: float, board: float = 7.0,
                  color: str = "#f2f0ea", trim: bool = True, base_height: float = 3.5,
                  group: list | None = None):
    """Horizontal shiplap boards with nickel gaps, plus optional 1x2 side/top trim and base strip."""
    import numpy as np
    from ._geo import box, hex_to_linear, make_image, mapped_local, mat, wall_grid_rects

    base_rgb = np.array(hex_to_linear(color), np.float32)
    h_span = max(z_to - z_from, 1.0)
    px = 16
    h_px = max(int(round(h_span * px)), 8)
    w_px = 64
    pitch = max(float(board) - 0.4, 2.0)  # e.g. 6.6" visible face for 7" nominal
    z_vals = np.arange(h_px, dtype=np.float32) / px
    q = z_vals % pitch
    line = q < 0.16
    rg = np.random.default_rng(3)
    tone = rg.uniform(0.97, 1.02, 40)[(z_vals // pitch).astype(int) % 40]
    gap_rgb = base_rgb * 0.26
    c = np.where(line[:, None], gap_rgb, base_rgb * tone[:, None])
    c = np.repeat(c[:, None], w_px, 1)
    H_ = np.repeat(np.clip(np.minimum(q - 0.08, (pitch - 0.08) - q) / 0.12, 0.0, 1.0)[:, None], w_px, 1).astype(np.float32)

    m = mat(f"rs_ship_{wall.id}", tuple(float(x) for x in base_rgb), 0.42)
    nt = m.node_tree
    nodes = nt.nodes
    tc = mapped_local(m, make_image(f"ship_c_{wall.id}", c), "X", "Z", wall.length, h_span, z_from)
    th = mapped_local(m, make_image(f"ship_h_{wall.id}", H_), "X", "Z", wall.length, h_span, z_from)
    b = nodes.new("ShaderNodeBump")
    b.inputs["Distance"].default_value = 0.12
    nt.links.new(th.outputs[0], b.inputs["Height"])
    nt.links.new(b.outputs[0], nodes["Principled BSDF"].inputs["Normal"])
    nt.links.new(tc.outputs[0], nodes["Principled BSDF"].inputs["Base Color"])

    M = _wall_matrix(wall)
    objs = []
    board_z0 = z_from + base_height if (trim and z_from < base_height) else z_from
    for u0, u1, za, zb in wall_grid_rects(wall.length, board_z0, z_to, openings):
        objs.append(box(u0, u1, 0.0, 0.4, za, zb, m, 0.0, M, group))

    if trim:
        trim_mat = mat(f"rs_ship_trim_{wall.id}", tuple(float(x) for x in base_rgb), 0.35)
        # Base strip over the boards (only where z_from == 0 or below board_z0)
        if board_z0 > z_from:
            for u0, u1, za, zb in wall_grid_rects(wall.length, z_from, board_z0, openings):
                objs.append(box(u0, u1, 0.0, 0.9, za, zb, trim_mat, 0.06, M, group))
        # Flat 1x2 (1.5" wide, 0.75" proud of 0.4" boards -> 1.15" deep) at sides and top
        side_z0 = board_z0
        side_z1 = z_to - 1.5
        if side_z1 > side_z0:
            for u0, u1, za, zb in wall_grid_rects(1.5, side_z0, side_z1, openings):
                objs.append(box(u0, u1, 0.0, 1.15, za, zb, trim_mat, 0.04, M, group))
            right_openings = [(max(0.0, o0 - (wall.length - 1.5)), max(0.0, o1 - (wall.length - 1.5)), oz0, oz1)
                              for o0, o1, oz0, oz1 in openings]
            for u0, u1, za, zb in wall_grid_rects(1.5, side_z0, side_z1, right_openings):
                objs.append(box(wall.length - 1.5 + u0, wall.length - 1.5 + u1, 0.0, 1.15, za, zb, trim_mat, 0.04, M, group))
        if z_to - 1.5 > side_z0:
            for u0, u1, za, zb in wall_grid_rects(wall.length, z_to - 1.5, z_to, openings):
                objs.append(box(u0, u1, 0.0, 1.15, za, zb, trim_mat, 0.04, M, group))
    return objs
