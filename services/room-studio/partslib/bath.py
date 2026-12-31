"""Bathroom fixtures, lighting, and floor tile finish."""
from __future__ import annotations

import math

from partslib import register_finish, register_part
from partslib._helpers import (
    add_point_light,
    clear_glass_mat,
    color_mat,
    faucet_geo,
    pal_and_frame,
    shade_mat,
    sink_countertop,
    u_handle,
)


def _mirror_mat():
    import bpy
    from partslib._geo import mat

    existing = bpy.data.materials.get("rs_mirror_glass")
    if existing is not None:
        return existing
    return mat("rs_mirror_glass", (0.86, 0.89, 0.90), r=0.015, metal=0.98)


@register_part("vanity", (36.0, 21.5, 34.5), (True, True, True), extra_params=("doors", "color"))
def build_vanity(size, M=None, group=None, doors: int = 2, color: str | None = None, **_params):
    from ._geo import box, shaker_door

    pal, M = pal_and_frame(M)
    W, D, H = size
    cab_mat = color_mat(pal, "paint", color, "vanity", r=0.40)
    top_mat = pal["enamel"]
    toe_h = min(4.2, H * 0.14)
    top_t = 1.25
    cab_z1 = H - top_t
    T = 0.75
    cav_z = cab_z1 - 6.0

    objs = [
        box(0.4, W - 0.4, 0.0, max(0.5, D - 3.0), 0.0, toe_h, pal["toe"], 0.0, M, group),
        # Lower carcass + left/right cheeks + back wall (open top center so sink bowl drops in cleanly)
        box(0.0, W, 0.0, max(0.5, D - T - 0.3), toe_h, cav_z, cab_mat, 0.04, M, group),
        box(0.0, 2.0, 0.0, max(0.5, D - T - 0.3), cav_z, cab_z1, cab_mat, 0.04, M, group),
        box(W - 2.0, W, 0.0, max(0.5, D - T - 0.3), cav_z, cab_z1, cab_mat, 0.04, M, group),
        box(2.0, W - 2.0, 0.0, 0.75, cav_z, cab_z1, cab_mat, 0.02, M, group),
    ]
    if doors == 1:
        objs.append(shaker_door(M, 0.25, W - 0.25, D - T - 0.3, D - 0.3, toe_h + 0.2, cab_z1 - 0.2, cab_mat, pal["black"], "top_r", group))
    else:
        dw = (W - 0.65) / 2.0
        objs.append(shaker_door(M, 0.25, 0.25 + dw, D - T - 0.3, D - 0.3, toe_h + 0.2, cab_z1 - 0.2, cab_mat, pal["black"], "top_r", group))
        objs.append(shaker_door(M, 0.40 + dw, W - 0.25, D - T - 0.3, D - 0.3, toe_h + 0.2, cab_z1 - 0.2, cab_mat, pal["black"], "top_l", group))

    objs.extend(sink_countertop(
        M, W, D, cab_z1, H,
        bowl_w=min(19.0, W * 0.58), bowl_d=min(13.5, D * 0.62), bowl_depth=5.8,
        top_mat=top_mat, bowl_mat=pal["white"], drain_mat=pal["chrome"], faucet_mat=pal["chrome"],
        group=group, pullout=False,
    ))
    return objs


@register_part("toilet", (18.0, 28.5, 30.0), (True, True, True), extra_params=("color",))
def build_toilet(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import box, disc, soft, tube

    pal, M = pal_and_frame(M)
    W, D, H = size
    porc = color_mat(pal, "enamel", color, "toilet", r=0.14, coat=0.35)
    cu = W / 2.0
    seat_z = min(15.2, H * 0.52)
    tank_d = min(8.2, D * 0.32)
    bowl_v0 = tank_d + 0.4
    bowl_len = D - bowl_v0

    objs = [
        # Sculpted pedestal base
        soft((cu, bowl_v0 + bowl_len * 0.44, seat_z * 0.45), (W * 0.56, bowl_len * 0.72, seat_z * 0.9), porc, 0.02, -0.15, 3.0, 0.0, M=M, group=group),
        # Bowl rim and closed seat/lid
        soft((cu, bowl_v0 + bowl_len * 0.5, seat_z - 3.0), (W * 0.80, bowl_len * 0.96, 6.0), porc, 0.0, 0.28, 2.4, 0.0, open_top=True, M=M, group=group),
        soft((cu, bowl_v0 + bowl_len * 0.5, seat_z + 0.35), (W * 0.84, bowl_len * 0.99, 1.7), porc, 0.0, 0.0, 2.4, 0.0, M=M, group=group),
        # Tank & bevelled lid
        box(1.0, W - 1.0, 0.8, tank_d, seat_z - 1.0, H - 1.0, porc, 0.45, M, group),
        box(0.5, W - 0.5, 0.4, tank_d + 0.4, H - 1.1, H, porc, 0.25, M, group),
        # Chrome flush handle on front-left of tank
        disc((2.8, tank_d, H - 3.2), 0.55, 0.3, pal["chrome"], "Y", 0.05, M=M, group=group),
        tube([(2.8, tank_d + 0.25, H - 3.2), (1.3, tank_d + 0.55, H - 3.2)], 0.20, pal["chrome"], M=M, group=group),
    ]
    return objs


@register_part("tub", (60.0, 32.0, 20.0), (True, True, True), extra_params=("color",))
def build_tub(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import disc, tub, tube

    pal, M = pal_and_frame(M)
    W, D, H = size
    tub_mat = color_mat(pal, "enamel", color, "tub", r=0.14, coat=0.35)
    drain_u = min(9.5, W * 0.18)
    objs = [
        tub(0.0, W, 0.0, D, 0.0, H, tub_mat, lip=2.4, deck=0.6, taper=1.6, M=M, group=group),
        disc((drain_u, D / 2.0, 0.62), 1.3, 0.08, pal["chrome"], "Z", 0.02, M=M, group=group),
        disc((drain_u, D / 2.0, 0.64), 0.65, 0.10, pal["hole"], "Z", 0.0, M=M, group=group),
        # Overflow plate + bath spout on drain end
        disc((2.7, D / 2.0, H - 4.5), 1.2, 0.25, pal["chrome"], "X", 0.05, M=M, group=group),
        tube([(1.4, D / 2.0, H + 0.02), (1.4, D / 2.0, H + 1.8), (5.5, D / 2.0, H + 1.8), (6.5, D / 2.0, H + 0.6)], 0.48, pal["chrome"], M=M, group=group),
        disc((1.4, D / 2.0 - 3.0, H + 0.02), 0.9, 1.4, pal["chrome"], "Z", 0.1, M=M, group=group),
        disc((1.4, D / 2.0 + 3.0, H + 0.02), 0.9, 1.4, pal["chrome"], "Z", 0.1, M=M, group=group),
    ]
    return objs


@register_part("shower", (48.0, 36.0, 84.0), (True, True, True), extra_params=("color",))
def build_shower(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import box, disc, tub, tube

    pal, M = pal_and_frame(M)
    W, D, H = size
    hw_mat = color_mat(pal, "chrome", color, "shower_hw", r=0.16, metal=1.0)
    pan_mat = pal["enamel"]
    glass_m = clear_glass_mat()

    pan_h = 3.8
    glass_z1 = min(H - 4.0, 78.0)
    door_split = W * 0.54
    objs = [
        # Low-threshold acrylic shower pan & center drain
        tub(0.0, W, 0.0, D, 0.0, pan_h, pan_mat, lip=2.4, deck=0.0, taper=0.15, M=M, group=group),
        box(W / 2.0 - 2.0, W / 2.0 + 2.0, D / 2.0 - 2.0, D / 2.0 + 2.0, 0.6, 0.72, pal["chrome"], 0.02, M, group),
        # Metal curb & wall U-channels
        box(0.2, W - 0.8, D - 1.6, D - 0.9, pan_h - 0.05, pan_h + 0.5, hw_mat, 0.02, M, group),
        box(W - 1.6, W - 0.9, 0.2, D - 0.9, pan_h - 0.05, pan_h + 0.5, hw_mat, 0.02, M, group),
        box(W - 1.6, W - 0.9, 0.0, 0.5, pan_h, glass_z1, hw_mat, 0.02, M, group),
        # Front fixed glass panel & hinged glass door
        box(0.2, door_split, D - 1.45, D - 1.05, pan_h + 0.4, glass_z1, glass_m, 0.0, M, group),
        box(door_split + 0.2, W - 1.45, D - 1.45, D - 1.05, pan_h + 0.4, glass_z1, glass_m, 0.0, M, group),
        # Right glass return
        box(W - 1.45, W - 1.05, 0.4, D - 1.45, pan_h + 0.4, glass_z1, glass_m, 0.0, M, group),
        # Door hinges & tubular pull handle
        box(W - 2.4, W - 1.35, D - 1.65, D - 0.85, pan_h + 8.0, pan_h + 11.0, hw_mat, 0.04, M, group),
        box(W - 2.4, W - 1.35, D - 1.65, D - 0.85, glass_z1 - 12.0, glass_z1 - 9.0, hw_mat, 0.04, M, group),
        *u_handle(door_split + 2.4, door_split + 2.4, D - 1.0, 1.8, 36.0, 46.0, 0.34, hw_mat, M, group),
        # Back-wall mixing valve & rainfall showerhead
        disc((W * 0.5, 0.1, 44.0), 3.0, 0.4, hw_mat, "Y", 0.08, M=M, group=group),
        tube([(W * 0.5, 0.5, 44.0), (W * 0.5, 2.2, 44.0), (W * 0.5, 2.2, 40.5)], 0.45, hw_mat, M=M, group=group),
        disc((W * 0.5, 0.1, min(H - 5.0, 77.0)), 1.4, 0.35, hw_mat, "Y", 0.05, M=M, group=group),
        tube([(W * 0.5, 0.3, min(H - 5.0, 77.0)), (W * 0.5, 11.0, min(H - 5.0, 77.0)), (W * 0.5, 12.5, min(H - 5.0, 77.0) - 2.5)], 0.45, hw_mat, M=M, group=group),
        disc((W * 0.5, 12.5, min(H - 5.0, 77.0) - 3.0), 4.4, 0.45, hw_mat, (0.0, 0.2, 1.0), 0.08, M=M, group=group),
    ]
    return objs


@register_part("mirror", (30.0, 1.2, 36.0), (True, True, True), extra_params=("color",))
def build_mirror(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import box

    pal, M = pal_and_frame(M)
    W, D, H = size
    frame_mat = color_mat(pal, "dark", color, "mirror_frame", r=0.32, metal=0.6)
    fw = min(0.95, W * 0.08, H * 0.08)
    return [
        box(0.0, fw, 0.0, D, 0.0, H, frame_mat, 0.06, M, group),
        box(W - fw, W, 0.0, D, 0.0, H, frame_mat, 0.06, M, group),
        box(fw, W - fw, 0.0, D, H - fw, H, frame_mat, 0.06, M, group),
        box(fw, W - fw, 0.0, D, 0.0, fw, frame_mat, 0.06, M, group),
        box(fw, W - fw, 0.1, D * 0.65, fw, H - fw, _mirror_mat(), 0.0, M, group),
    ]


@register_part("sconce", (5.5, 6.0, 13.0), (True, True, True), light=True, extra_params=("color",))
def build_sconce(size, M=None, group=None, light_group=None, color: str | None = None, **_params):
    from ._geo import disc, soft, tube

    pal, M = pal_and_frame(M)
    W, D, H = size
    hw_mat = color_mat(pal, "dark", color, "sconce_hw", r=0.25, metal=0.8)
    s_mat = shade_mat("rs_sconce_shade", (0.88, 0.85, 0.80))
    cu = W / 2.0
    bp_z = H * 0.34
    shade_v = D * 0.62
    sh_r = min(W * 0.45, D * 0.38)
    sh_h = H * 0.56

    objs = [
        disc((cu, 0.05, bp_z), min(2.3, W * 0.42), 0.55, hw_mat, "Y", 0.08, M=M, group=group),
        tube([(cu, 0.5, bp_z), (cu, shade_v, bp_z), (cu, shade_v, bp_z + 2.2)], 0.28, hw_mat, M=M, group=group),
        soft((cu, shade_v, bp_z + 2.0 + sh_h * 0.5), (sh_r * 2.0, sh_r * 2.0, sh_h), s_mat, 0.0, 0.32, 2.0, 0.0, open_top="ring", M=M, group=group),
        disc((cu, shade_v, bp_z + 2.2), 0.9, 1.5, pal["lite"], "Z", 0.3, M=M, group=group),
    ]
    lgrp = light_group if light_group is not None else group
    add_point_light("rs_sconce_pt", (cu, shade_v, bp_z + 2.0 + sh_h * 0.45), energy=9000.0, radius=2.2, M=M, group=lgrp)
    return objs


@register_part("towel_bar", (24.0, 3.2, 2.5), (True, True, True), extra_params=("color",))
def build_towel_bar(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import disc, tube

    pal, M = pal_and_frame(M)
    W, D, H = size
    bar_mat = color_mat(pal, "chrome", color, "towelbar", r=0.16, metal=1.0)
    cz = H / 2.0
    r_ros = min(1.15, H * 0.46)
    u_l, u_r = min(1.5, W * 0.12), max(W - 1.5, W * 0.88)
    bar_v = D - 0.45
    return [
        disc((u_l, 0.05, cz), r_ros, 0.35, bar_mat, "Y", 0.06, M=M, group=group),
        disc((u_r, 0.05, cz), r_ros, 0.35, bar_mat, "Y", 0.06, M=M, group=group),
        tube([(u_l, 0.3, cz), (u_l, bar_v, cz)], 0.36, bar_mat, M=M, group=group),
        tube([(u_r, 0.3, cz), (u_r, bar_v, cz)], 0.36, bar_mat, M=M, group=group),
        tube([(max(0.2, u_l - 0.8), bar_v, cz), (min(W - 0.2, u_r + 0.8), bar_v, cz)], 0.38, bar_mat, M=M, group=group),
    ]


@register_part("medicine_cabinet", (22.0, 5.5, 30.0), (True, True, True), extra_params=("color",))
def build_medicine_cabinet(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import box

    pal, M = pal_and_frame(M)
    W, D, H = size
    box_mat = color_mat(pal, "white", color, "medcab", r=0.35)
    fw = 0.65
    return [
        box(0.15, W - 0.15, 0.0, D - 0.9, 0.15, H - 0.15, box_mat, 0.05, M, group),
        box(0.0, fw, D - 0.9, D, 0.0, H, pal["chrome"], 0.04, M, group),
        box(W - fw, W, D - 0.9, D, 0.0, H, pal["chrome"], 0.04, M, group),
        box(fw, W - fw, D - 0.9, D, H - fw, H, pal["chrome"], 0.04, M, group),
        box(fw, W - fw, D - 0.9, D, 0.0, fw, pal["chrome"], 0.04, M, group),
        box(fw, W - fw, D - 0.8, D - 0.15, fw, H - fw, _mirror_mat(), 0.0, M, group),
    ]


@register_part("faucet", (6.0, 6.5, 9.5), (True, True, True), extra_params=("color",))
def build_faucet(size, M=None, group=None, color: str | None = None, **_params):
    pal, M = pal_and_frame(M)
    W, D, H = size
    f_mat = color_mat(pal, "chrome", color, "faucet", r=0.14, metal=1.0)
    scale = max(0.4, min(W / 6.0, D / 6.5, H / 9.5))
    return faucet_geo(W / 2.0, min(1.5, D * 0.25), 0.0, f_mat, M, group, scale=scale, pullout=False)


@register_finish("floor_tile")
def build_floor_tile(color: str = "#d8d4cc", name: str = "floor_tile",
                     tile: tuple[float, float] = (12.0, 24.0)):
    """Porcelain floor tile finish in world/object (X, Y) coordinates."""
    import numpy as np
    from ._geo import hex_to_linear, make_image, mapped_local, mat

    tw, th_in = float(tile[0]), float(tile[1])
    grout = 0.12
    step_x, step_y = tw + grout, th_in + grout
    px = 16
    span_x, span_y = step_x * 4.0, step_y * 4.0
    w_px = max(int(round(span_x * px)), 32)
    h_px = max(int(round(span_y * px)), 32)

    rg = np.random.default_rng(31)
    y, x = np.mgrid[0:h_px, 0:w_px].astype(np.float32)
    tx, ty = step_x * px, step_y * px
    row = (y // ty).astype(int)
    xx = x + (row % 2) * (tx * 0.5)
    col_idx = (xx // tx).astype(int)
    dx = np.minimum(xx % tx, tx - xx % tx)
    dy = np.minimum(y % ty, ty - y % ty)
    d = np.minimum(dx, dy) - (grout * px) / 2.0
    e = np.clip(d / (0.08 * px), 0.0, 1.0)

    tone = rg.uniform(0.93, 1.05, (16, 16))
    a = tone[row % 16, col_idx % 16]
    speck = rg.normal(0.0, 0.015, (h_px, w_px)).astype(np.float32)

    base_rgb = np.array(hex_to_linear(color), np.float32)
    grout_rgb = np.clip(base_rgb * 0.55, 0.04, 0.65)
    c = np.clip(base_rgb * a[..., None] * (1.0 + speck[..., None]), 0.01, 1.0)
    c = np.where((d > 0)[..., None], c, grout_rgb)
    H_ = np.where(d > 0, 0.45 + 0.55 * np.sin(e * math.pi / 2.0), 0.0).astype(np.float32)
    R_ = np.where(d > 0, 0.18, 0.85).astype(np.float32)

    m = mat(name, tuple(float(v) for v in base_rgb), 0.18)
    nt = m.node_tree
    nodes = nt.nodes
    bsdf = nodes["Principled BSDF"]
    tc = mapped_local(m, make_image(f"{name}_c", c), "X", "Y", span_x, span_y)
    th_n = mapped_local(m, make_image(f"{name}_h", H_), "X", "Y", span_x, span_y)
    tr = mapped_local(m, make_image(f"{name}_r", R_), "X", "Y", span_x, span_y)
    b = nodes.new("ShaderNodeBump")
    b.inputs["Distance"].default_value = 0.08
    b.inputs["Strength"].default_value = 0.75
    nt.links.new(tc.outputs[0], bsdf.inputs["Base Color"])
    nt.links.new(th_n.outputs[0], b.inputs["Height"])
    nt.links.new(b.outputs[0], bsdf.inputs["Normal"])
    nt.links.new(tr.outputs[0], bsdf.inputs["Roughness"])
    return m
