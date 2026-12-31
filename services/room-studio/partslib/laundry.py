"""Laundry and utility room parts in their local (u along wall, v into room, z up) frame."""
from __future__ import annotations

import math

from partslib import register_part


def _pal_and_frame(M_world):
    from mathutils import Matrix
    from ._geo import get_palette

    return get_palette(), (M_world if M_world is not None else Matrix())


@register_part("laundry_sink", (24.0, 24.0, 34.0), (True, True, True))
def build_laundry_sink(size, M=None, group=None, **_params):
    from ._geo import disc, tub, tube

    pal, M = _pal_and_frame(M)
    W, D, H = size
    objs = []
    tub_z0 = max(14.0, H - 14.0)
    tub_z1 = H - 0.4
    taper = min(2.0, W * 0.08)
    objs.append(tub(0.4, W - 0.4, 0.3, D - 0.2, tub_z0, tub_z1, pal["white"], lip=1.1, deck=min(3.2, D * 0.15), taper=taper, M=M, group=group))

    for u in (min(3.0, W * 0.15), W - min(3.0, W * 0.15)):
        for v in (min(3.2, D * 0.15), D - min(3.0, D * 0.15)):
            objs.append(tube([(u, v, tub_z0 + 0.5), (u, v, 0.1)], 0.62, pal["white"], M=M, group=group))

    dx = W * 0.375
    objs.append(tube([(dx, D * 0.5, tub_z0), (dx, D * 0.5, 14.0), (dx, 5.0, 13.0), (dx, 0.2, 13.0)], 0.8, pal["white"], M=M, group=group))

    # Chrome faucet
    fu, fv = W * 0.52, min(2.6, D * 0.12)
    objs.append(disc((fu, fv, tub_z1), 1.25, 0.5, pal["chrome"], "Z", 0.15, M=M, group=group))
    objs.append(tube([(fu, fv, tub_z1 + 0.3), (fu, fv, tub_z1 + 5.0)], 0.85, pal["chrome"], M=M, group=group))
    objs.append(tube([
        (fu, fv, tub_z1 + 3.4),
        (fu, fv + 0.4, tub_z1 + 7.4),
        (fu, fv + 3.5, tub_z1 + 9.8),
        (fu, fv + 7.0, tub_z1 + 9.0),
        (fu, fv + 9.0, tub_z1 + 6.8),
    ], 0.62, pal["chrome"], M=M, group=group))
    objs.append(tube([(fu, fv + 7.6, tub_z1 + 8.4), (fu, fv + 9.4, tub_z1 + 6.1)], 0.82, pal["chrome"], M=M, group=group))
    objs.append(tube([
        (fu + 0.6, fv, tub_z1 + 3.8),
        (fu + 2.0, fv, tub_z1 + 4.3),
        (fu + 3.2, fv + 0.3, tub_z1 + 6.0),
        (fu + 3.7, fv + 0.7, tub_z1 + 8.0),
    ], 0.42, pal["chrome"], M=M, group=group))

    # Soap bottle
    su, sv = W * 0.26, min(2.7, D * 0.13)
    objs.append(disc((su, sv, tub_z1 + 0.02), 1.35, 5.0, pal["amber"], "Z", 0.35, M=M, group=group))
    objs.append(disc((su, sv, tub_z1 + 4.9), 0.55, 0.8, pal["black"], "Z", 0.05, M=M, group=group))
    objs.append(tube([(su, sv, tub_z1 + 5.6), (su, sv, tub_z1 + 6.7)], 0.17, pal["black"], M=M, group=group))
    objs.append(tube([(su, sv, tub_z1 + 6.7), (su, sv + 1.6, tub_z1 + 6.6)], 0.24, pal["black"], M=M, group=group))
    objs.append(disc((su, sv, tub_z1 + 1.4), 1.37, 2.4, pal["label"], "Z", 0.0, M=M, group=group))
    return objs


@register_part("washer_top", (27.0, 28.0, 38.0), (True, True, True))
def build_washer_top(size, M=None, group=None, **_params):
    from mathutils import Matrix
    from ._geo import box, disc, side

    pal, M = _pal_and_frame(M)
    W, D, H = size
    b, f = 1.6, D
    deck = H - 3.6
    objs = [
        side([(b, 1.0), (f, 1.0), (f, deck - 1.6), (f - 0.9, deck), (b, deck)], 0.0, W, pal["enamel"], 0.45, M, group),
        box(0.8, W - 0.8, b + 0.5, f - 1.2, 0.0, 1.2, pal["hole"], 0.0, M, group),
        side([(b + 0.2, deck - 0.3), (b + 5.4, deck - 0.3), (b + 3.4, H), (b + 2.6, H), (b + 0.2, H)], 0.25, W - 0.25, pal["dark"], 0.35, M, group),
        side([(b + 5.6, deck + 0.05), (f - 1.5, deck + 0.05), (f - 1.3, deck + 0.45), (f - 1.7, deck + 0.85), (b + 5.6, deck + 1.15)], 1.2, W - 1.2, pal["glass"], 0.15, M, group),
        side([(f - 1.9, deck + 0.1), (f - 1.0, deck + 0.1), (f - 1.0, deck + 0.75), (f - 1.9, deck + 0.95)], 1.4, W - 1.4, pal["steel"], 0.12, M, group),
    ]
    fa = M @ Matrix.Translation((0.0, b + 4.4, deck + 1.9)) @ Matrix.Rotation(-math.atan2(2.0, 5.9), 4, "X")
    objs.append(box(4.0, W - 4.0, 0.0, 0.10, -1.4, 1.5, pal["grey"], 0.05, fa, group))
    mid = W * 0.5
    objs.append(box(mid - 1.7, mid + 1.7, 0.05, 0.16, -0.9, 1.0, pal["blue"], 0.0, fa, group))
    for off in (-6.5, -4.3, 4.3, 6.5):
        u = mid + off
        if 4.5 < u < W - 4.5:
            for z in (-0.8, 0.45):
                objs.append(box(u - 0.65, u + 0.65, 0.05, 0.15, z - 0.25, z + 0.35, pal["dark"], 0.03, fa, group))
                objs.append(box(u - 0.40, u + 0.40, 0.14, 0.165, z - 0.02, z + 0.06, pal["lite"], 0.0, fa, group))
    objs.append(disc((1.7, f + 0.02, deck - 4.2), 1.0, 0.06, pal["grey"], "Y", 0.02, M=M, group=group))
    return objs


@register_part("dryer", (29.0, 28.0, 36.0), (True, True, True))
def build_dryer(size, M=None, group=None, **_params):
    from mathutils import Matrix, Vector
    from ._geo import box, disc, side

    pal, M = _pal_and_frame(M)
    W, D, H = size
    b, f = 1.6, D
    deck = H - 3.6
    objs = [
        side([(b, 1.0), (f, 1.0), (f, deck - 1.6), (f - 0.9, deck), (b, deck)], 0.0, W, pal["enamel"], 0.45, M, group),
        box(0.8, W - 0.8, b + 0.5, f - 1.2, 0.0, 1.2, pal["hole"], 0.0, M, group),
        side([(b + 0.2, deck - 0.3), (b + 5.6, deck - 0.3), (b + 3.7, H), (b + 2.7, H), (b + 0.2, H)], 0.25, W - 0.25, pal["enamel"], 0.5, M, group),
    ]
    fb = M @ Matrix.Translation((0.0, b + 4.6, deck + 1.8)) @ Matrix.Rotation(-math.atan2(1.9, 5.6), 4, "X")
    dial_axis = fb.to_3x3() @ Vector((0, 1, 0))
    for u in (W * 0.22, W * 0.42, W * 0.76):
        c = fb @ Vector((u, 0.0, 0.1))
        objs.append(disc(c, 1.25, 0.18, pal["grey"], dial_axis, 0.04, group=group))
        objs.append(disc(c, 0.90, 0.90, pal["rim"], dial_axis, 0.14, group=group))
        for i in range(9):
            t = math.radians(-130 + i * 32)
            objs.append(box(
                u + 1.65 * math.sin(t) - 0.05,
                u + 1.65 * math.sin(t) + 0.05,
                0.02, 0.06,
                0.1 + 1.65 * math.cos(t) - 0.12,
                0.1 + 1.65 * math.cos(t) + 0.12,
                pal["grey"], 0.0, fb, group,
            ))
    objs.append(box(3.0, W - 3.0, f - 0.1, f + 0.65, 6.5, deck - 5.0, pal["enamel"], 0.45, M, group))
    objs.append(box(3.8, 5.2, f + 0.5, f + 0.85, 14.5, 20.5, pal["grey"], 0.1, M, group))
    return objs


@register_part("outlet", (2.75, 0.3, 4.5), (False, False, False), surface_mount=True)
def build_outlet(size, M=None, group=None, **_params):
    from mathutils import Matrix
    from ._geo import box, prism

    pal, M = _pal_and_frame(M)
    W, D, H = size
    cu, cz = W / 2.0, H / 2.0
    objs = [box(0.0, W, 0.0, D * 0.67, 0.0, H, pal["white"], 0.07, M, group)]
    for dz in (0.95, -0.95):
        z = cz + dz
        rec_m = M @ Matrix.Translation((cu, D * 0.67, z)) @ Matrix.Rotation(-math.pi / 2, 4, "X")
        objs.append(prism(
            [(0.66 * math.cos(2 * math.pi * i / 24), 0.66 * math.sin(2 * math.pi * i / 24)) for i in range(24)],
            0.0, 0.05, pal["white"], 0.0, rec_m, group,
        ))
        for du, hh in ((-0.25, 0.18), (0.25, 0.15)):
            objs.append(box(cu + du - 0.045, cu + du + 0.045, D * 0.80, D * 0.90, z + 0.02, z + 0.02 + 2 * hh, pal["hole"], 0.0, M, group))
        objs.append(box(cu - 0.1, cu + 0.1, D * 0.80, D * 0.90, z - 0.42, z - 0.22, pal["hole"], 0.0, M, group))
    return objs


@register_part("ceiling_dome", (13.2, 13.2, 2.2), (False, False, False), solid=False, light=True, ceiling_mounted=True)
def build_ceiling_dome(size, x: float = 0.0, y: float = 0.0, ceiling: float = 96.0, group=None, **_params):
    import bpy
    from ._geo import disc, link, mat

    pal, _ = _pal_and_frame(None)
    dome_mat = mat("rs_lampdome", (0.9, 0.9, 0.9), 0.5)
    dome_bsdf = dome_mat.node_tree.nodes["Principled BSDF"]
    dome_bsdf.inputs["Emission Color"].default_value = (1.0, 0.86, 0.68, 1.0)
    dome_bsdf.inputs["Emission Strength"].default_value = 6.0

    objs = [
        disc((x, y, ceiling - 1.1), 6.6, 1.1, pal["white"], "Z", 0.3, group=group),
        disc((x, y, ceiling - 2.0), 5.9, 0.95, dome_mat, "Z", 0.4, group=group),
    ]
    ld = bpy.data.lights.new("rs_ceiling_pt", "POINT")
    ld.shadow_soft_size = 5.0
    ld.energy = 17000.0
    ld.color = (1.0, 0.90, 0.79)
    pt = bpy.data.objects.new("rs_ceiling_pt", ld)
    link(pt, group)
    pt.location = (x, y, ceiling - 7.5)
    pt.visible_camera = False
    pt.visible_glossy = False

    ad = bpy.data.lights.new("rs_ceiling_area", "AREA")
    ad.shape = "DISK"
    ad.size = 11.5
    ad.energy = 43000.0
    ad.color = (1.0, 0.90, 0.79)
    ar = bpy.data.objects.new("rs_ceiling_area", ad)
    link(ar, group)
    ar.location = (x, y, ceiling - 2.3)
    ar.visible_camera = False
    ar.visible_glossy = False
    return objs


@register_part("wall_cabinet", (24.0, 12.0, 30.0), (True, True, True), extra_params=("doors", "color"))
def build_wall_cabinet(size, M=None, group=None, doors: int = 2, color: str | None = None, **_params):
    from ._geo import box, hex_to_linear, mat, shaker_door

    pal, M = _pal_and_frame(M)
    W, D, H = size
    cab_mat = mat(f"rs_cab_{color}", hex_to_linear(color), 0.42) if color else pal["paint"]
    T = 0.75
    gap = 0.2
    seam = 0.12
    objs = [box(0.0, W, 0.0, max(0.5, D - T), 0.1, H - 0.1, cab_mat, 0.03, M, group)]
    if doors == 1:
        objs.append(shaker_door(M, gap, W - gap, D - T, D, 0.0, H, cab_mat, pal["black"], "r", group))
    else:
        dw = (W - 2 * gap - seam) / 2.0
        objs.append(shaker_door(M, gap, gap + dw, D - T, D, 0.0, H, cab_mat, pal["black"], "r", group))
        objs.append(shaker_door(M, gap + dw + seam, W - gap, D - T, D, 0.0, H, cab_mat, pal["black"], "l", group))
    return objs


@register_part("base_cabinet", (24.0, 24.0, 34.5), (True, True, True), extra_params=("doors", "color"))
def build_base_cabinet(size, M=None, group=None, doors: int = 2, color: str | None = None, **_params):
    from ._geo import box, hex_to_linear, mat, shaker_door

    pal, M = _pal_and_frame(M)
    W, D, H = size
    cab_mat = mat(f"rs_basecab_{color}", hex_to_linear(color), 0.42) if color else pal["paint"]
    T = 0.75
    toe_h = min(4.5, H * 0.15)
    drawer_h = min(6.2, H * 0.22)
    z_split = H - drawer_h
    objs = [
        box(0.0, W, 0.0, max(0.5, D - 3.0), 0.0, toe_h, pal["toe"], 0.0, M, group),
        box(0.0, W, 0.0, max(0.5, D - T), toe_h, H, cab_mat, 0.03, M, group),
        box(0.2, W - 0.2, D - T, D, z_split + 0.1, H - 0.2, cab_mat, 0.07, M, group),
        shaker_door(M, 0.2, W - 0.2, D - T, D, z_split + 0.1, H - 0.2, cab_mat, pal["black"], "center_top", group),
    ]
    if doors == 1:
        objs.append(shaker_door(M, 0.2, W - 0.2, D - T, D, toe_h + 0.2, z_split - 0.1, cab_mat, pal["black"], "r", group))
    else:
        dw = (W - 0.52) / 2.0
        objs.append(shaker_door(M, 0.2, 0.2 + dw, D - T, D, toe_h + 0.2, z_split - 0.1, cab_mat, pal["black"], "r", group))
        objs.append(shaker_door(M, 0.32 + dw, W - 0.2, D - T, D, toe_h + 0.2, z_split - 0.1, cab_mat, pal["black"], "l", group))
    return objs


@register_part("shelf", (24.0, 10.0, 1.5), (True, True, False), extra_params=("brackets",))
def build_shelf(size, M=None, group=None, brackets: bool = True, **_params):
    from ._geo import box, bracket

    pal, M = _pal_and_frame(M)
    W, D, H = size
    objs = [box(0.0, W, 0.0, D, 0.0, H, pal["oak"], 0.08, M, group)]
    if brackets:
        v_drop = min(8.0, max(5.0, D * 0.8))
        positions = [min(3.5, W * 0.2), max(W - 3.5, W * 0.8)] if W <= 36 else [3.5, W / 2.0, W - 3.5]
        for u in positions:
            bracket(u, max(4.0, D - 1.5), 0.0, pal["black"], M, v_drop=v_drop, group=group)
    return objs


@register_part("counter", (48.0, 18.0, 1.5), (True, True, False), extra_params=("round", "brackets"))
def build_counter(size, M=None, group=None, round: float = 0.0, brackets: bool = True,
                  at: float = 0.0, wall_length: float = 100.0, **_params):
    import numpy as np
    from ._geo import bracket, prism

    pal, M = _pal_and_frame(M)
    W, D, H = size
    r = min(float(round or 0.0), W * 0.45, D - 0.5)
    # Round the exposed corner away from the nearest wall corner
    round_end = (at <= max(wall_length - (at + W), 0.0))
    if r > 0.2:
        ts = np.linspace(0.0, math.pi / 2.0, 13)
        if round_end:
            pts = [(0.0, 0.0), (W, 0.0)] + [
                (W - r + r * math.cos(t), D - r + r * math.sin(t)) for t in ts
            ] + [(0.0, D)]
        else:
            pts = [(0.0, 0.0), (W, 0.0), (W, D)] + [
                (r - r * math.cos(t), D - r + r * math.sin(t)) for t in reversed(ts)
            ]
    else:
        pts = [(0.0, 0.0), (W, 0.0), (W, D), (0.0, D)]

    objs = [prism(pts, 0.0, H, pal["oak"], 0.08, M, group)]
    if brackets:
        u_lo = 3.0 if (round_end or r <= 0.2) else max(3.0, r + 1.0)
        u_hi = (W - 3.0) if (not round_end or r <= 0.2) else min(W - 3.0, W - r - 1.0)
        count = max(2, int(round_count := math.ceil((u_hi - u_lo) / 18.0)) + 1)
        us = np.linspace(u_lo, u_hi, count).tolist() if u_hi > u_lo else [W / 2.0]
        for u in us:
            bracket(float(u), max(6.0, D - 2.0), 0.0, pal["black"], M, v_drop=12.0, group=group)
    return objs


@register_part("hamper", (13.0, 16.0, 22.0), (True, True, True))
def build_hamper(size, M=None, group=None, at: float = 0.0, **_params):
    from mathutils import Matrix
    from ._geo import box, disc, soft, words

    pal, M = _pal_and_frame(M)
    W, D, H = size
    cu = W / 2.0
    bw = max(4.0, W - 0.6)
    bd = max(4.0, D - 1.0)
    cv = 0.7 + bd / 2.0  # keep back clear of wall & outlets even with wave noise
    body_h = max(8.0, H - 2.5)
    seed = 1.0 + (at % 7.0)
    objs = [
        soft((cu, cv, 1.6 + body_h / 2.0), (bw, bd, body_h), pal["felt"], 0.18, 0.05, 9.0, seed * 3.1, open_top=True, M=M, group=group),
        soft((cu, cv, H - 2.6), (bw + 0.8, bd + 0.8, 5.0), pal["mesh"], 0.14, 0.0, 9.0, seed * 3.1, open_top="ring", M=M, group=group),
        soft((cu, cv, H * 0.66), (bw * 0.84, bd * 0.82, 5.5), pal["cloth"], 0.55, 0.0, 3.0, seed * 5.0, M=M, group=group),
        box(0.6, W - 0.6, 0.9, D - 0.5, 1.8, 2.4, pal["hole"], 0.0, M, group),
    ]
    for u in (1.5, W - 1.5):
        for v in (1.6, D - 1.2):
            objs.append(disc((u, v, 0.8), 0.8, 0.55, pal["black"], "X", 0.1, M=M, group=group))

    # Upright text facing +v (into the room), reading left-to-right along -u
    txt_m = M @ Matrix((
        (-1.0, 0.0, 0.0, cu),
        (0.0, 0.0, 1.0, D - 0.05),
        (0.0, 1.0, 0.0, H * 0.42),
        (0.0, 0.0, 0.0, 1.0),
    ))
    objs.append(words("LAUNDRY", min(2.3, W * 0.18), pal["hole"], txt_m, group=group))
    return objs


@register_part("led_strip", (22.0, 0.5, 0.2), (True, False, False), solid=True, surface_mount=True, light=True)
def build_led_strip(size, M=None, group=None, light_group=None, **_params):
    import bpy
    from mathutils import Matrix
    from ._geo import box, link

    pal, M = _pal_and_frame(M)
    W, D, H = size
    objs = [box(0.0, W, 0.0, D, 0.0, H, pal["lite"], 0.02, M, group)]

    # Downward-facing warm area light (placed in light_group so lamp pass vs strip pass are separable)
    ld = bpy.data.lights.new("rs_led_strip", "AREA")
    ld.shape = "RECTANGLE"
    ld.size = W
    ld.size_y = 0.5
    ld.energy = 95.0 * W
    ld.color = (1.0, 0.78, 0.52)
    lo = bpy.data.objects.new("rs_led_strip", ld)
    link(lo, light_group if light_group is not None else group)
    lo.matrix_world = M @ Matrix.Translation((W / 2.0, max(2.0, D + 1.5), -0.05))
    lo.visible_camera = False
    return objs


@register_part("hanging_rod", (24.0, 12.0, 2.0), (True, False, False))
def build_hanging_rod(size, M=None, group=None, **_params):
    from ._geo import disc, tube

    pal, M = _pal_and_frame(M)
    W, D, H = size
    rv = max(4.0, D - 2.0)
    rz = H / 2.0
    objs = [tube([(0.0, rv, rz), (W, rv, rz)], 0.5, pal["black"], M=M, group=group)]
    for u in (0.8, W - 0.8):
        objs.append(tube([(u, 0.1, rz), (u, rv, rz)], 0.4, pal["black"], M=M, group=group))
        objs.append(disc((u, 0.1, rz), 1.1, 0.25, pal["black"], "Y", 0.05, M=M, group=group))
    if W > 48.0:
        u = W / 2.0
        objs.append(tube([(u, 0.1, rz), (u, rv, rz)], 0.4, pal["black"], M=M, group=group))
        objs.append(disc((u, 0.1, rz), 1.1, 0.25, pal["black"], "Y", 0.05, M=M, group=group))
    return objs
