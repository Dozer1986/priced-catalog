"""Kitchen appliances, cabinetry, countertops, and island."""
from __future__ import annotations

import math

from partslib import register_part
from partslib._helpers import (
    cabinet_drawer_front,
    color_mat,
    pal_and_frame,
    sink_countertop,
)


@register_part("range", (30.0, 27.0, 36.0), (True, True, True), extra_params=("color",))
def build_range(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import box, disc, tube

    pal, M = pal_and_frame(M)
    W, D, H = size
    body_mat = color_mat(pal, "steel", color, "range", r=0.26, metal=0.9)
    toe_h = 2.2
    ctrl_h = 3.8
    deck_z0 = H - 0.5
    objs = [
        box(0.4, W - 0.4, 0.0, D - 1.5, 0.0, toe_h, pal["toe"], 0.0, M, group),
        box(0.0, W, 0.0, D - 1.2, toe_h, deck_z0, body_mat, 0.12, M, group),
        # Glass cooktop surface & 4 burner grates
        box(0.6, W - 0.6, 1.0, D - 3.2, deck_z0, H, pal["dark"], 0.06, M, group),
        # Front sloped control panel
        box(0.2, W - 0.2, D - 3.0, D - 0.3, H - ctrl_h - 0.6, deck_z0, body_mat, 0.1, M, group),
        # Oven window door & lower warming drawer
        box(0.4, W - 0.4, D - 1.2, D - 0.2, 6.2, H - ctrl_h - 1.0, body_mat, 0.12, M, group),
        box(3.4, W - 3.4, D - 0.25, D - 0.08, 9.5, H - ctrl_h - 4.2, pal["glass"], 0.06, M, group),
        box(0.4, W - 0.4, D - 1.2, D - 0.2, toe_h + 0.2, 5.8, body_mat, 0.1, M, group),
        # Oven & drawer handles
        tube([(2.5, D - 0.2, H - ctrl_h - 2.4), (2.5, D + 1.1, H - ctrl_h - 2.4), (W - 2.5, D + 1.1, H - ctrl_h - 2.4), (W - 2.5, D - 0.2, H - ctrl_h - 2.4)], 0.34, pal["chrome"], M=M, group=group),
        tube([(4.0, D - 0.2, 4.6), (4.0, D + 0.85, 4.6), (W - 4.0, D + 0.85, 4.6), (W - 4.0, D - 0.2, 4.6)], 0.26, pal["chrome"], M=M, group=group),
        # Digital clock display
        box(W / 2.0 - 2.4, W / 2.0 + 2.4, D - 0.35, D - 0.2, H - ctrl_h + 0.8, H - ctrl_h + 2.1, pal["blue"], 0.02, M, group),
    ]
    # Cooktop burner rings
    for bu in (W * 0.26, W * 0.74):
        for bv in (D * 0.28, D * 0.66):
            objs.append(disc((bu, bv, H + 0.02), min(3.4, W * 0.12), 0.35, pal["black"], "Z", 0.05, M=M, group=group))
            objs.append(disc((bu, bv, H + 0.12), min(1.8, W * 0.06), 0.28, pal["dark"], "Z", 0.04, M=M, group=group))
    # Control knobs
    for ku in (W * 0.12, W * 0.24, W * 0.76, W * 0.88):
        objs.append(disc((ku, D - 0.3, H - ctrl_h + 1.4), 0.75, 0.75, pal["chrome"], "Y", 0.08, M=M, group=group))
    return objs


@register_part("fridge", (36.0, 30.0, 70.0), (True, True, True), extra_params=("color",))
def build_fridge(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import box, tube

    pal, M = pal_and_frame(M)
    W, D, H = size
    body_mat = color_mat(pal, "steel", color, "fridge", r=0.24, metal=0.9)
    toe_h = 2.6
    frz_z1 = min(23.0, H * 0.33)
    dv0, dv1 = D - 2.6, D - 0.3
    mid = W / 2.0
    objs = [
        box(0.4, W - 0.4, 0.0, D - 2.2, 0.0, toe_h, pal["toe"], 0.0, M, group),
        box(0.0, W, 0.0, dv0, toe_h, H, body_mat, 0.14, M, group),
        # Bottom freezer drawer + horizontal handle
        box(0.25, W - 0.25, dv0, dv1, toe_h + 0.2, frz_z1, body_mat, 0.18, M, group),
        tube([(3.5, dv1, frz_z1 - 2.0), (3.5, dv1 + 1.2, frz_z1 - 2.0), (W - 3.5, dv1 + 1.2, frz_z1 - 2.0), (W - 3.5, dv1, frz_z1 - 2.0)], 0.34, pal["chrome"], M=M, group=group),
        # Left & right French doors
        box(0.25, mid - 0.15, dv0, dv1, frz_z1 + 0.4, H - 0.2, body_mat, 0.18, M, group),
        box(mid + 0.15, W - 0.25, dv0, dv1, frz_z1 + 0.4, H - 0.2, body_mat, 0.18, M, group),
        # Ice/water dispenser recess on left door
        box(mid * 0.35, mid * 0.72, dv1 - 0.7, dv1 + 0.02, frz_z1 + 14.0, frz_z1 + 24.5, pal["dark"], 0.06, M, group),
        # Vertical French-door handles
        tube([(mid - 1.9, dv1, frz_z1 + 5.0), (mid - 1.9, dv1 + 1.3, frz_z1 + 5.0), (mid - 1.9, dv1 + 1.3, H - 6.0), (mid - 1.9, dv1, H - 6.0)], 0.36, pal["chrome"], M=M, group=group),
        tube([(mid + 1.9, dv1, frz_z1 + 5.0), (mid + 1.9, dv1 + 1.3, frz_z1 + 5.0), (mid + 1.9, dv1 + 1.3, H - 6.0), (mid + 1.9, dv1, H - 6.0)], 0.36, pal["chrome"], M=M, group=group),
    ]
    return objs


@register_part("dishwasher", (24.0, 24.0, 34.0), (True, True, True), extra_params=("color",))
def build_dishwasher(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import box, tube

    pal, M = pal_and_frame(M)
    W, D, H = size
    body_mat = color_mat(pal, "steel", color, "dishwasher", r=0.26, metal=0.9)
    toe_h = 3.8
    return [
        box(0.4, W - 0.4, 0.0, D - 2.4, 0.0, toe_h, pal["toe"], 0.0, M, group),
        box(0.0, W, 0.0, D - 1.1, toe_h, H, body_mat, 0.08, M, group),
        box(0.25, W - 0.25, D - 1.1, D - 0.15, toe_h + 0.2, H - 0.2, body_mat, 0.14, M, group),
        box(W * 0.25, W * 0.75, D - 0.2, D - 0.05, H - 1.6, H - 0.8, pal["dark"], 0.02, M, group),
        box(W * 0.5 - 1.2, W * 0.5 + 1.2, D - 0.08, D + 0.02, H - 1.35, H - 1.05, pal["blue"], 0.0, M, group),
        tube([(2.5, D - 0.15, H - 4.0), (2.5, D + 1.0, H - 4.0), (W - 2.5, D + 1.0, H - 4.0), (W - 2.5, D - 0.15, H - 4.0)], 0.30, pal["chrome"], M=M, group=group),
    ]


@register_part("hood", (30.0, 20.0, 28.0), (True, True, True), extra_params=("color",))
def build_hood(size, M=None, group=None, color: str | None = None, **_params):
    import bmesh
    import bpy
    from ._geo import box, link

    pal, M = pal_and_frame(M)
    W, D, H = size
    hood_mat = color_mat(pal, "steel", color, "hood", r=0.25, metal=0.9)
    lip_h = min(2.2, H * 0.12)
    canopy_z1 = min(8.5, H * 0.38)
    duct_w = min(11.5, W * 0.42)
    duct_d = min(10.5, D * 0.55)
    du0, du1 = (W - duct_w) / 2.0, (W + duct_w) / 2.0

    # Tapered canopy frustum
    bm = bmesh.new()
    bot = [bm.verts.new(p) for p in ((0.0, 0.0, lip_h), (W, 0.0, lip_h), (W, D, lip_h), (0.0, D, lip_h))]
    top = [bm.verts.new(p) for p in ((du0, 0.0, canopy_z1), (du1, 0.0, canopy_z1), (du1, duct_d, canopy_z1), (du0, duct_d, canopy_z1))]
    for i in range(4):
        bm.faces.new((bot[i], bot[(i + 1) % 4], top[(i + 1) % 4], top[i]))
    bm.faces.new(bot[::-1])
    bm.faces.new(top)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    me = bpy.data.meshes.new("rs_hood_canopy")
    bm.to_mesh(me)
    bm.free()
    canopy = bpy.data.objects.new("rs_hood_canopy", me)
    link(canopy, group)
    me.materials.append(hood_mat)
    canopy.matrix_world = M
    bev = canopy.modifiers.new("b", "BEVEL")
    bev.width = 0.10
    bev.segments = 2

    objs = [
        canopy,
        box(0.0, W, 0.0, D, 0.0, lip_h, hood_mat, 0.08, M, group),
        box(1.5, W - 1.5, 1.5, D - 1.5, 0.15, 0.4, pal["grey"], 0.02, M, group),
        box(du0, du1, 0.0, duct_d, canopy_z1, H, hood_mat, 0.08, M, group),
    ]
    for bu in (W / 2.0 - 2.4, W / 2.0 - 0.8, W / 2.0 + 0.8, W / 2.0 + 2.4):
        objs.append(box(bu - 0.3, bu + 0.3, D - 0.05, D + 0.15, lip_h * 0.35, lip_h * 0.65, pal["dark"], 0.02, M, group))
    return objs


@register_part("sink_base", (36.0, 24.0, 36.0), (True, True, True), extra_params=("doors", "color"))
def build_sink_base(size, M=None, group=None, doors: int = 2, color: str | None = None, **_params):
    from ._geo import box, shaker_door

    pal, M = pal_and_frame(M)
    W, D, H = size
    cab_mat = color_mat(pal, "paint", color, "sinkbase", r=0.40)
    toe_h = min(4.2, H * 0.14)
    top_t = 1.5
    cab_z1 = H - top_t
    false_h = min(6.0, cab_z1 * 0.2)
    z_split = cab_z1 - false_h
    T = 0.75

    objs = [
        box(0.4, W - 0.4, 0.0, max(0.5, D - 3.0), 0.0, toe_h, pal["toe"], 0.0, M, group),
        box(0.0, W, 0.0, max(0.5, D - T - 0.5), toe_h, cab_z1, cab_mat, 0.04, M, group),
        shaker_door(M, 0.25, W - 0.25, D - T - 0.5, D - 0.5, z_split + 0.1, cab_z1 - 0.15, cab_mat, pal["black"], "none", group),
    ]
    if doors == 1:
        objs.append(shaker_door(M, 0.25, W - 0.25, D - T - 0.5, D - 0.5, toe_h + 0.2, z_split - 0.15, cab_mat, pal["black"], "r", group))
    else:
        dw = (W - 0.65) / 2.0
        objs.append(shaker_door(M, 0.25, 0.25 + dw, D - T - 0.5, D - 0.5, toe_h + 0.2, z_split - 0.15, cab_mat, pal["black"], "r", group))
        objs.append(shaker_door(M, 0.40 + dw, W - 0.25, D - T - 0.5, D - 0.5, toe_h + 0.2, z_split - 0.15, cab_mat, pal["black"], "l", group))

    objs.extend(sink_countertop(
        M, W, D, cab_z1, H,
        bowl_w=min(26.0, W - 5.0), bowl_d=min(15.5, D - 6.5), bowl_depth=7.5,
        top_mat=pal["enamel"], bowl_mat=pal["steel"], drain_mat=pal["chrome"], faucet_mat=pal["chrome"],
        group=group, pullout=True,
    ))
    return objs


@register_part("drawer_base", (24.0, 24.0, 34.5), (True, True, True), extra_params=("drawers", "color"))
def build_drawer_base(size, M=None, group=None, drawers: int = 3, color: str | None = None, **_params):
    from ._geo import box

    pal, M = pal_and_frame(M)
    W, D, H = size
    cab_mat = color_mat(pal, "paint", color, "drawerbase", r=0.40)
    n = max(1, int(drawers))
    T = 0.75
    toe_h = min(4.2, H * 0.14)
    objs = [
        box(0.4, W - 0.4, 0.0, max(0.5, D - 3.0), 0.0, toe_h, pal["toe"], 0.0, M, group),
        box(0.0, W, 0.0, max(0.5, D - T), toe_h, H, cab_mat, 0.04, M, group),
    ]
    span = H - toe_h - 0.3
    gap = 0.2
    if n >= 2:
        top_h = min(6.2, span * 0.24)
        rem_h = (span - top_h - n * gap) / (n - 1)
        heights = [rem_h] * (n - 1) + [top_h]
    else:
        heights = [span - gap]
    z = toe_h + 0.15
    for dh in heights:
        objs.extend(cabinet_drawer_front(M, 0.2, W - 0.2, D - T, D, z, z + dh, cab_mat, pal["black"], group))
        z += dh + gap
    return objs


@register_part("tall_cabinet", (24.0, 24.0, 84.0), (True, True, True), extra_params=("doors", "color"))
def build_tall_cabinet(size, M=None, group=None, doors: int = 2, color: str | None = None, **_params):
    from ._geo import box, shaker_door

    pal, M = pal_and_frame(M)
    W, D, H = size
    cab_mat = color_mat(pal, "paint", color, "tallcab", r=0.40)
    T = 0.75
    toe_h = min(4.2, H * 0.06)
    z_mid = min(34.5, H * 0.42)
    objs = [
        box(0.4, W - 0.4, 0.0, max(0.5, D - 3.0), 0.0, toe_h, pal["toe"], 0.0, M, group),
        box(0.0, W, 0.0, max(0.5, D - T), toe_h, H, cab_mat, 0.04, M, group),
    ]
    for z0, z1 in ((toe_h + 0.2, z_mid - 0.15), (z_mid + 0.15, H - 0.2)):
        if doors == 1:
            objs.append(shaker_door(M, 0.2, W - 0.2, D - T, D, z0, z1, cab_mat, pal["black"], "r", group))
        else:
            dw = (W - 0.55) / 2.0
            objs.append(shaker_door(M, 0.2, 0.2 + dw, D - T, D, z0, z1, cab_mat, pal["black"], "r", group))
            objs.append(shaker_door(M, 0.35 + dw, W - 0.2, D - T, D, z0, z1, cab_mat, pal["black"], "l", group))
    return objs


@register_part("corner_base", (36.0, 36.0, 34.5), (True, True, True), extra_params=("hand", "color"))
def build_corner_base(size, M=None, group=None, hand: str = "l", color: str | None = None, **_params):
    from mathutils import Matrix
    from ._geo import box, prism, shaker_door

    pal, M = pal_and_frame(M)
    W, D, H = size
    cab_mat = color_mat(pal, "paint", color, "cornerbase", r=0.40)
    T = 0.75
    toe_h = min(4.2, H * 0.14)
    leg_d = min(24.0, W * 0.68, D * 0.68)

    if hand == "r":
        uw0 = W - leg_d
        toe_pts = [(0.0, 0.0), (W, 0.0), (W, D - 0.4), (uw0 + 2.8, D - 0.4), (uw0 + 2.8, leg_d - 2.8), (0.0, leg_d - 2.8)]
        cab_pts = [(0.0, 0.0), (W, 0.0), (W, D), (uw0 + T, D), (uw0 + T, leg_d - T), (0.0, leg_d - T)]
        stile = box(uw0, uw0 + T, leg_d - T, leg_d, toe_h, H, cab_mat, 0.03, M, group)
        wing_m = M @ Matrix.Translation((uw0 + T, 0.0, 0.0)) @ Matrix.Rotation(math.pi / 2.0, 4, "Z")
        wing_u0, wing_u1 = leg_d + 0.15, D - 0.2
        front_u0, front_u1 = 0.2, uw0 - 0.15
    else:
        toe_pts = [(0.0, 0.0), (W, 0.0), (W, leg_d - 2.8), (leg_d - 2.8, leg_d - 2.8), (leg_d - 2.8, D - 0.4), (0.0, D - 0.4)]
        cab_pts = [(0.0, 0.0), (W, 0.0), (W, leg_d - T), (leg_d - T, leg_d - T), (leg_d - T, D), (0.0, D)]
        stile = box(leg_d - T, leg_d, leg_d - T, leg_d, toe_h, H, cab_mat, 0.03, M, group)
        wing_m = M @ Matrix.Translation((leg_d - T, D, 0.0)) @ Matrix.Rotation(-math.pi / 2.0, 4, "Z")
        wing_u0, wing_u1 = 0.2, D - leg_d - 0.15
        front_u0, front_u1 = leg_d + 0.15, W - 0.2

    return [
        prism(toe_pts, 0.0, toe_h, pal["toe"], 0.0, M, group),
        prism(cab_pts, toe_h, H, cab_mat, 0.03, M, group),
        stile,
        shaker_door(M, front_u0, front_u1, leg_d - T, leg_d, toe_h + 0.2, H - 0.2, cab_mat, pal["black"], "l", group),
        shaker_door(wing_m, wing_u0, wing_u1, 0.0, T, toe_h + 0.2, H - 0.2, cab_mat, pal["black"], "r", group),
    ]


@register_part("counter_run", (60.0, 25.0, 1.5), (True, True, True), extra_params=("back", "color"))
def build_counter_run(size, M=None, group=None, back: bool = True, color: str | None = None, **_params):
    from ._geo import box

    pal, M = pal_and_frame(M)
    W, D, H = size
    top_mat = color_mat(pal, "enamel", color, "counterrun", r=0.14, coat=0.35)
    slab_h = min(1.5, H) if H <= 2.5 else 1.5
    objs = [box(0.0, W, 0.0, D, 0.0, slab_h, top_mat, 0.12, M, group)]
    if back:
        lip_h = max(3.5, H - slab_h) if H > 2.5 else 4.0
        objs.append(box(0.0, W, 0.0, 0.75, slab_h - 0.05, slab_h + lip_h, top_mat, 0.06, M, group))
    return objs


@register_part("island", (72.0, 38.0, 36.0), (True, True, True), extra_params=("color",))
def build_island(size, M=None, group=None, color: str | None = None, **_params):
    from mathutils import Matrix
    from ._geo import box, shaker_door

    pal, M = pal_and_frame(M)
    W, D, H = size
    cab_mat = color_mat(pal, "dark", color, "island", r=0.40)
    top_mat = pal["enamel"]
    toe_h = min(4.2, H * 0.14)
    top_t = 1.5
    cab_z1 = H - top_t
    T = 0.75
    cab_d = min(24.0, D * 0.66)
    drawer_h = min(6.0, cab_z1 * 0.22)
    z_split = cab_z1 - drawer_h

    objs = [
        # Countertop spanning full W x D (leaving overhang on +v seating side)
        box(0.0, W, 0.0, D, cab_z1, H, top_mat, 0.14, M, group),
        box(1.2, W - 1.2, 2.0, cab_d - 1.2, 0.0, toe_h, pal["toe"], 0.0, M, group),
        box(0.8, W - 0.8, T, cab_d - 0.4, toe_h, cab_z1, cab_mat, 0.04, M, group),
        # Decorative end panels on left/right
        shaker_door(M @ Matrix.Translation((0.8, 0.0, 0.0)) @ Matrix.Rotation(math.pi / 2.0, 4, "Z"),
                    T, cab_d - 0.4, 0.0, 0.65, toe_h + 0.2, cab_z1 - 0.2, cab_mat, pal["black"], "none", group),
        shaker_door(M @ Matrix.Translation((W - 0.8, cab_d - 0.4, 0.0)) @ Matrix.Rotation(-math.pi / 2.0, 4, "Z"),
                    0.0, cab_d - T - 0.4, 0.0, 0.65, toe_h + 0.2, cab_z1 - 0.2, cab_mat, pal["black"], "none", group),
    ]
    # Working-side drawers + shaker doors facing -v (toward back wall)
    work_m = M @ Matrix.Translation((W, T, 0.0)) @ Matrix.Rotation(math.pi, 4, "Z")
    n_bays = 3 if W >= 56.0 else 2
    bay_w = (W - 2.0) / n_bays
    for i in range(n_bays):
        bu0 = 1.0 + i * bay_w + 0.1
        bu1 = 1.0 + (i + 1) * bay_w - 0.1
        objs.extend(cabinet_drawer_front(work_m, bu0, bu1, 0.0, T, z_split + 0.1, cab_z1 - 0.2, cab_mat, pal["rim"], group))
        objs.append(shaker_door(work_m, bu0, bu1, 0.0, T, toe_h + 0.2, z_split - 0.1, cab_mat, pal["rim"], "r" if i % 2 == 0 else "l", group))

    # Overhang corbels under seating edge
    for cu in (6.0, W / 2.0, W - 6.0):
        objs.append(box(cu - 0.8, cu + 0.8, cab_d - 0.5, D - 2.5, cab_z1 - 1.4, cab_z1, cab_mat, 0.08, M, group))
    return objs
