"""Living room, office, and home bar parts, finishes, and ceiling can light."""
from __future__ import annotations

import math

from partslib import register_finish, register_part
from partslib._helpers import (
    add_point_light,
    add_spot_light,
    cabinet_drawer_front,
    clear_glass_mat,
    color_mat,
    emissive_mat,
    pal_and_frame,
    shade_mat,
    wall_matrix,
)


@register_part("high_top_table", (42.0, 24.0, 42.0), (True, True, True), extra_params=("color",))
def build_high_top_table(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import box, tube

    pal, M = pal_and_frame(M)
    W, D, H = size
    frame_mat = color_mat(pal, "dark", color, "hightop_frame", r=0.38, metal=0.6)
    top_t = 1.5
    apron_h = 2.6
    leg_r = 0.85
    in_u, in_v = min(2.2, W * 0.12), min(2.2, D * 0.12)

    objs = [
        box(0.0, W, 0.0, D, H - top_t, H, pal["oak"], 0.14, M, group),
        box(in_u, W - in_u, in_v, D - in_v, H - top_t - apron_h, H - top_t, frame_mat, 0.05, M, group),
    ]
    corners = [(in_u, in_v), (W - in_u, in_v), (W - in_u, D - in_v), (in_u, D - in_v)]
    for u, v in corners:
        objs.append(box(u - leg_r, u + leg_r, v - leg_r, v + leg_r, 0.3, H - top_t, frame_mat, 0.08, M, group))
        objs.append(box(u - leg_r - 0.15, u + leg_r + 0.15, v - leg_r - 0.15, v + leg_r + 0.15, 0.0, 0.35, pal["black"], 0.03, M, group))
    fz = min(11.0, H * 0.28)
    for (u0, v0), (u1, v1) in zip(corners, corners[1:] + corners[:1]):
        objs.append(tube([(u0, v0, fz), (u1, v1, fz)], 0.42, frame_mat, M=M, group=group))
    return objs


@register_part("stool_back", (17.0, 18.0, 41.0), (True, True, True), extra_params=("color",))
def build_stool_back(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import box, soft, tube

    pal, M = pal_and_frame(M)
    W, D, H = size
    seat_mat = color_mat(pal, "linen", color, "stool_seat", r=0.85)
    frame_mat = pal["dark"]
    seat_z = min(H - 9.0, H * 0.71)
    foot_z = min(11.0, seat_z * 0.38)
    in_b = 1.1
    # 4 tapered legs slightly inset at seat, wider at floor
    legs = [
        ((in_b, in_b, 0.0), (in_b + 1.0, in_b + 1.2, seat_z)),
        ((W - in_b, in_b, 0.0), (W - in_b - 1.0, in_b + 1.2, seat_z)),
        ((in_b, D - in_b, 0.0), (in_b + 1.0, D - in_b - 1.0, seat_z)),
        ((W - in_b, D - in_b, 0.0), (W - in_b - 1.0, D - in_b - 1.0, seat_z)),
    ]
    objs = []
    for bot, top in legs:
        objs.append(tube([bot, top], 0.46, frame_mat, M=M, group=group))
    # Footrest bars + stainless front scuff plate
    t = foot_z / max(seat_z, 1.0)
    fpts = [(b[0] + (tp[0] - b[0]) * t, b[1] + (tp[1] - b[1]) * t, foot_z) for b, tp in legs]
    for a, b, m in (
        (fpts[0], fpts[1], frame_mat),
        (fpts[0], fpts[2], frame_mat),
        (fpts[1], fpts[3], frame_mat),
        (fpts[2], fpts[3], pal["steel"]),
    ):
        objs.append(tube([a, b], 0.34, m, M=M, group=group))
    # Seat pan + cushion
    objs.append(box(1.5, W - 1.5, 1.8, D - 1.6, seat_z - 0.6, seat_z + 0.5, frame_mat, 0.1, M, group))
    objs.append(soft((W / 2.0, D * 0.52, seat_z + 1.3), (W - 2.6, D - 3.0, 2.3), seat_mat, 0.10, 0.0, 7.0, 2.1, M=M, group=group))
    # Backrest posts + cushioned lumbar back
    for bu in (2.2, W - 2.2):
        objs.append(tube([(bu, 2.4, seat_z), (bu, 1.4, seat_z + (H - seat_z) * 0.55), (bu, 0.9, H - 0.8)], 0.42, frame_mat, M=M, group=group))
    back_z0 = seat_z + max(3.8, (H - seat_z) * 0.38)
    objs.append(soft((W / 2.0, 1.65, 0.5 * (back_z0 + H)), (W - 2.8, 2.2, H - back_z0), seat_mat, 0.08, 0.0, 6.0, 4.3, M=M, group=group))
    return objs


@register_part("bar_cabinet", (60.0, 20.0, 82.0), (True, True, True), extra_params=("open", "color"))
def build_bar_cabinet(size, M=None, group=None, open: bool = False, color: str | None = None, **_params):
    from ._geo import box, disc, shaker_door, tube

    pal, M = pal_and_frame(M)
    W, D, H = size
    cab_mat = color_mat(pal, "dark", color, "barcab", r=0.40)
    led_mat = emissive_mat("rs_bar_led", (0.95, 0.90, 0.82), (1.0, 0.82, 0.56), strength=4.5)
    glass_m = clear_glass_mat()

    toe_h = 3.5
    deck_z0 = min(33.0, H * 0.41)
    deck_z1 = deck_z0 + 1.5
    # Lower base section
    objs = [
        box(0.4, W - 0.4, 0.0, D - 3.0, 0.0, toe_h, pal["toe"], 0.0, M, group),
        box(0.0, W, 0.0, D - 1.0, toe_h, deck_z0, cab_mat, 0.05, M, group),
        box(0.0, W, 0.0, D, deck_z0, deck_z1, pal["oak"], 0.12, M, group),
    ]
    n_doors = 3 if W >= 46.0 else 2
    gap = 0.25
    dw = (W - 2 * gap - (n_doors - 1) * 0.15) / n_doors
    for i in range(n_doors):
        u0 = gap + i * (dw + 0.15)
        objs.append(shaker_door(M, u0, u0 + dw, D - 1.0, D - 0.15, toe_h + 0.2, deck_z0 - 0.2, cab_mat, pal["rim"], "r" if i % 2 == 0 else "l", group))

    # Upper hutch with lit shelves & pocket doors
    up_d = min(D - 1.5, 14.5)
    side_t = 1.6
    crown_h = 2.4
    up_z1 = H - crown_h
    objs.extend([
        box(0.0, W, 0.0, 0.5, deck_z1, up_z1, pal["oak"], 0.0, M, group),
        box(0.0, side_t, 0.0, up_d, deck_z1, up_z1, cab_mat, 0.05, M, group),
        box(W - side_t, W, 0.0, up_d, deck_z1, up_z1, cab_mat, 0.05, M, group),
        box(0.0, W, 0.0, up_d + 0.5, up_z1, H, cab_mat, 0.1, M, group),
    ])
    # Top valance warm LED
    objs.append(box(side_t + 0.5, W - side_t - 0.5, up_d * 0.4, up_d * 0.65, up_z1 - 0.25, up_z1, led_mat, 0.0, M, group))

    # Lit shelves + bar bottles
    inner_u0, inner_u1 = side_t + 1.0, W - side_t - 1.0
    n_shelves = 2 if H - deck_z1 < 44 else 3
    step_z = (up_z1 - deck_z1) / (n_shelves + 1)
    bottle_mats = (pal["amber"], pal["dark"], pal["blue"], pal["label"])
    for si in range(1, n_shelves + 1):
        sz = deck_z1 + si * step_z
        objs.append(box(inner_u0, inner_u1, 0.5, up_d - 1.3, sz - 0.75, sz, pal["oak"], 0.06, M, group))
        objs.append(box(inner_u0 + 0.5, inner_u1 - 0.5, up_d * 0.35, up_d * 0.6, sz - 0.95, sz - 0.75, led_mat, 0.0, M, group))
        # Bottles & glassware on shelf
        for bi in range(4):
            bu = inner_u0 + 4.0 + bi * ((inner_u1 - inner_u0 - 8.0) / 3.5)
            bv = 3.2 + (bi % 2) * 2.2
            bm = bottle_mats[(si + bi) % len(bottle_mats)]
            objs.append(disc((bu, bv, sz), 1.15, 5.2, bm, "Z", 0.25, M=M, group=group))
            objs.append(tube([(bu, bv, sz + 5.0), (bu, bv, sz + 7.4)], 0.38, bm, M=M, group=group))

    # Pocket doors: closed across front vs slid back into sides
    door_z0, door_z1 = deck_z1 + 0.2, up_z1 - 0.2
    stile = 1.6
    if open:
        for pu0, pu1, hu in ((side_t + 0.1, side_t + 0.85, side_t + 0.95), (W - side_t - 0.85, W - side_t - 0.1, W - side_t - 0.95)):
            objs.append(box(pu0, pu1, 0.8, up_d - 0.2, door_z0, door_z1, cab_mat, 0.04, M, group))
            objs.append(box(hu - 0.18, hu + 0.18, up_d - 0.2, up_d + 0.35, 0.5 * (door_z0 + door_z1) - 3.0, 0.5 * (door_z0 + door_z1) + 3.0, pal["rim"], 0.03, M, group))
    else:
        half_w = (W - 2 * side_t - 0.4) / 2.0
        for idx, (du0, du1) in enumerate(((side_t + 0.15, side_t + 0.15 + half_w), (W - side_t - 0.15 - half_w, W - side_t - 0.15))):
            v0, v1 = up_d - 1.0, up_d - 0.2
            objs.extend([
                box(du0, du0 + stile, v0, v1, door_z0, door_z1, cab_mat, 0.05, M, group),
                box(du1 - stile, du1, v0, v1, door_z0, door_z1, cab_mat, 0.05, M, group),
                box(du0 + stile, du1 - stile, v0, v1, door_z0, door_z0 + stile, cab_mat, 0.05, M, group),
                box(du0 + stile, du1 - stile, v0, v1, door_z1 - stile, door_z1, cab_mat, 0.05, M, group),
                box(du0 + stile, du1 - stile, v0 + 0.25, v1 - 0.25, door_z0 + stile, door_z1 - stile, glass_m, 0.0, M, group),
            ])
            hu = du1 - 0.8 if idx == 0 else du0 + 0.8
            cz = 0.5 * (door_z0 + door_z1)
            objs.append(box(hu - 0.2, hu + 0.2, v1, v1 + 0.8, cz - 3.5, cz + 3.5, pal["rim"], 0.05, M, group))
    return objs


@register_part("under_counter_fridge", (24.0, 23.5, 34.0), (True, True, True), extra_params=("color",))
def build_under_counter_fridge(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import box, disc, tube

    pal, M = pal_and_frame(M)
    W, D, H = size
    body_mat = color_mat(pal, "dark", color, "ucf_body", r=0.30, metal=0.5)
    trim_mat = pal["steel"]
    glass_m = clear_glass_mat()
    led_mat = emissive_mat("rs_ucf_led", (0.85, 0.92, 1.0), (0.82, 0.92, 1.0), strength=4.0)

    toe_h = 3.5
    objs = [
        # Louvered toe grille
        box(0.3, W - 0.3, 0.0, D - 1.2, 0.0, toe_h, pal["toe"], 0.0, M, group),
    ]
    for z in (0.9, 1.7, 2.5):
        objs.append(box(1.5, W - 1.5, D - 1.25, D - 0.9, z, z + 0.3, pal["dark"], 0.02, M, group))

    # Recessed dark interior cavity (back, top, bottom, sides)
    wall_t = 1.4
    cav_v = D - 1.5
    objs.extend([
        box(0.0, W, 0.0, 1.2, toe_h, H, body_mat, 0.05, M, group),
        box(0.0, wall_t, 0.0, cav_v, toe_h, H, body_mat, 0.05, M, group),
        box(W - wall_t, W, 0.0, cav_v, toe_h, H, body_mat, 0.05, M, group),
        box(wall_t, W - wall_t, 0.0, cav_v, toe_h, toe_h + 1.2, body_mat, 0.03, M, group),
        box(wall_t, W - wall_t, 0.0, cav_v, H - 1.5, H, body_mat, 0.05, M, group),
        box(wall_t + 0.8, W - wall_t - 0.8, cav_v - 3.5, cav_v - 2.0, H - 1.75, H - 1.5, led_mat, 0.0, M, group),
    ])

    # Chrome wine/beverage racks + bottles visible through glass door
    for ri, rz in enumerate((toe_h + 7.0, toe_h + 13.5, toe_h + 20.0)):
        if rz > H - 4.0:
            break
        objs.append(box(wall_t + 0.3, W - wall_t - 0.3, 2.0, cav_v - 1.2, rz, rz + 0.35, trim_mat, 0.02, M, group))
        bottle_len = max(2.0, min(6.8, cav_v - 5.2))
        for bi in range(3):
            bu = wall_t + 3.8 + bi * ((W - 2 * wall_t - 7.6) / 2.0)
            objs.append(disc((bu, 3.0, rz + 1.5), 1.25, bottle_len, pal["amber"] if (ri + bi) % 2 == 0 else pal["dark"], "Y", 0.2, M=M, group=group))

    # Stainless-framed glass door + tubular handle
    dz0, dz1 = toe_h + 0.2, H - 0.2
    fw = 1.9
    dv0, dv1 = D - 1.3, D - 0.15
    objs.extend([
        box(0.2, fw, dv0, dv1, dz0, dz1, trim_mat, 0.08, M, group),
        box(W - fw, W - 0.2, dv0, dv1, dz0, dz1, trim_mat, 0.08, M, group),
        box(fw, W - fw, dv0, dv1, dz0, dz0 + fw, trim_mat, 0.08, M, group),
        box(fw, W - fw, dv0, dv1, dz1 - fw, dz1, trim_mat, 0.08, M, group),
        box(fw, W - fw, dv0 + 0.35, dv1 - 0.35, dz0 + fw, dz1 - fw, glass_m, 0.0, M, group),
        tube([(W - 1.1, dv1, dz0 + 3.0), (W - 1.1, D + 1.1, dz0 + 3.0), (W - 1.1, D + 1.1, dz1 - 3.0), (W - 1.1, dv1, dz1 - 3.0)], 0.38, trim_mat, M=M, group=group),
    ])
    return objs


def _seating_frame(W: float, D: float, H: float, seat_mat, leg_mat, n_cushions: int, M, group):
    from ._geo import box, soft, tube

    leg_h = 5.0
    arm_w = min(6.2, W * 0.16)
    arm_h = min(23.5, H * 0.72)
    back_t = 6.0
    deck_z1 = 11.5

    objs = []
    for lu in (2.2, W - 2.2):
        for lv in (2.2, D - 2.2):
            objs.append(tube([(lu, lv, 0.0), (lu, lv, leg_h)], 0.85, leg_mat, M=M, group=group))

    objs.extend([
        box(0.4, W - 0.4, 0.4, D - 0.6, leg_h, deck_z1, seat_mat, 0.45, M, group),
        box(0.0, arm_w, 0.4, D - 0.4, leg_h, arm_h, seat_mat, 0.55, M, group),
        box(W - arm_w, W, 0.4, D - 0.4, leg_h, arm_h, seat_mat, 0.55, M, group),
        box(arm_w - 0.5, W - arm_w + 0.5, 0.0, back_t, leg_h, H - 1.8, seat_mat, 0.55, M, group),
    ])

    inner_w = W - 2 * arm_w
    cw = inner_w / n_cushions
    seat_d = D - back_t - 0.4
    for i in range(n_cushions):
        cu = arm_w + (i + 0.5) * cw
        objs.append(soft((cu, back_t + seat_d * 0.5, deck_z1 + 3.0), (cw - 0.5, seat_d, 6.2), seat_mat, 0.18, 0.0, 6.0, 1.7 + i * 2.3, M=M, group=group))
        objs.append(soft((cu, back_t + 3.4, 0.5 * (deck_z1 + 6.0 + H)), (cw - 0.6, 6.4, H - deck_z1 - 5.5), seat_mat, 0.22, 0.06, 5.0, 3.1 + i * 1.9, M=M, group=group))
    return objs


@register_part("sofa", (84.0, 36.0, 33.0), (True, True, True), extra_params=("color",))
def build_sofa(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import soft

    pal, M = pal_and_frame(M)
    W, D, H = size
    seat_mat = color_mat(pal, "linen", color, "sofa", r=0.92)
    n_cushions = 3 if W >= 68.0 else 2
    objs = _seating_frame(W, D, H, seat_mat, pal["oak"], n_cushions, M, group)
    # Throw pillows at corners
    arm_w = min(6.2, W * 0.16)
    objs.append(soft((arm_w + 4.5, 11.5, 22.0), (9.5, 4.5, 10.5), pal["cloth"], 0.25, 0.0, 3.5, 7.2, M=M, group=group))
    objs.append(soft((W - arm_w - 4.5, 11.5, 22.0), (9.5, 4.5, 10.5), pal["cloth"], 0.25, 0.0, 3.5, 9.4, M=M, group=group))
    return objs


@register_part("lounge_chair", (32.0, 34.0, 32.0), (True, True, True), extra_params=("color",))
def build_lounge_chair(size, M=None, group=None, color: str | None = None, **_params):
    pal, M = pal_and_frame(M)
    W, D, H = size
    seat_mat = color_mat(pal, "cloth", color, "lounge", r=0.90)
    return _seating_frame(W, D, H, seat_mat, pal["oak"], 1, M, group)


@register_part("tv", (56.0, 2.5, 32.0), (True, True, True), extra_params=("color",))
def build_tv(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import box, mat

    pal, M = pal_and_frame(M)
    W, D, H = size
    bezel_mat = color_mat(pal, "dark", color, "tv_bezel", r=0.30, metal=0.4)
    screen_mat = mat("rs_tv_screen", (0.015, 0.017, 0.022), r=0.05, coat=0.65)
    mw, mh = min(W * 0.45, 18.0), min(H * 0.45, 12.0)
    bezel = 0.55
    chin = 1.0
    v_back = max(0.4, D - 1.2)
    return [
        # Wall mount bracket
        box((W - mw) / 2.0, (W + mw) / 2.0, 0.0, v_back, (H - mh) / 2.0, (H + mh) / 2.0, pal["black"], 0.04, M, group),
        # Slim TV chassis
        box(0.0, W, v_back, D - 0.12, 0.0, H, bezel_mat, 0.08, M, group),
        # Glossy dark screen
        box(bezel, W - bezel, D - 0.22, D, chin, H - bezel, screen_mat, 0.02, M, group),
        # Tiny standby indicator
        box(W / 2.0 - 0.2, W / 2.0 + 0.2, D - 0.05, D + 0.02, 0.35, 0.55, pal["lite"], 0.0, M, group),
    ]


@register_part("bookcase", (36.0, 12.0, 72.0), (True, True, True), extra_params=("color",))
def build_bookcase(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import box

    pal, M = pal_and_frame(M)
    W, D, H = size
    wood_mat = color_mat(pal, "oak", color, "bookcase", r=0.42)
    side_t = 0.85
    toe_h = 3.2
    crown_h = 1.2
    objs = [
        box(0.0, W, 0.0, 0.45, 0.0, H, wood_mat, 0.0, M, group),
        box(0.0, side_t, 0.0, D, 0.0, H, wood_mat, 0.06, M, group),
        box(W - side_t, W, 0.0, D, 0.0, H, wood_mat, 0.06, M, group),
        box(side_t, W - side_t, 0.0, D - 0.5, 0.0, toe_h, wood_mat, 0.04, M, group),
        box(side_t, W - side_t, 0.0, D, H - crown_h, H, wood_mat, 0.08, M, group),
    ]
    n_spaces = max(3, int(round((H - toe_h - crown_h) / 13.5)))
    step_z = (H - toe_h - crown_h) / n_spaces
    book_mats = (pal["linen"], pal["amber"], pal["dark"], pal["paint"], pal["label"])
    for i in range(1, n_spaces):
        sz = toe_h + i * step_z
        objs.append(box(side_t, W - side_t, 0.4, D - 0.25, sz - 0.8, sz, wood_mat, 0.05, M, group))
        # Books on alternating shelves
        if i % 2 == 1 and W > 14.0:
            bu = side_t + 1.8 + (i % 3) * 3.0
            for bi in range(5):
                bw = 1.1 + (bi % 2) * 0.35
                bh = min(step_z - 2.0, 7.8 + (bi % 3) * 1.1)
                if bu + bw < W - side_t - 1.5:
                    objs.append(box(bu, bu + bw, 1.5, min(D - 1.2, 8.8), sz, sz + bh, book_mats[(i + bi) % len(book_mats)], 0.05, M, group))
                    bu += bw + 0.15
    return objs


@register_part("file_cabinet", (18.0, 22.0, 29.0), (True, True, True), extra_params=("drawers", "color"))
def build_file_cabinet(size, M=None, group=None, drawers: int = 2, color: str | None = None, **_params):
    from ._geo import box

    pal, M = pal_and_frame(M)
    W, D, H = size
    cab_mat = color_mat(pal, "grey", color, "filecab", r=0.35, metal=0.4)
    n_drawers = max(1, int(drawers))
    toe_h = 1.4
    top_t = 0.6
    objs = [
        box(0.4, W - 0.4, 0.4, D - 0.8, 0.0, toe_h, pal["toe"], 0.0, M, group),
        box(0.0, W, 0.0, D - 0.9, toe_h, H, cab_mat, 0.06, M, group),
    ]
    span_z = H - toe_h - top_t
    gap = 0.25
    dh = (span_z - (n_drawers + 1) * gap) / n_drawers
    for i in range(n_drawers):
        z0 = toe_h + gap + i * (dh + gap)
        z1 = z0 + dh
        objs.append(box(0.35, W - 0.35, D - 0.9, D - 0.15, z0, z1, cab_mat, 0.08, M, group))
        # Label holder + sleek pull
        cz = 0.5 * (z0 + z1)
        cu = W / 2.0
        objs.append(box(cu - 1.6, cu + 1.6, D - 0.15, D + 0.05, cz + 0.6, cz + 1.8, pal["steel"], 0.02, M, group))
        objs.append(box(cu - 2.6, cu + 2.6, D - 0.15, D + 0.65, cz - 0.5, cz + 0.1, pal["chrome"], 0.05, M, group))
    return objs


@register_part("desk", (60.0, 28.0, 30.0), (True, True, True), extra_params=("color",))
def build_desk(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import box

    pal, M = pal_and_frame(M)
    W, D, H = size
    leg_mat = color_mat(pal, "dark", color, "desk_frame", r=0.35, metal=0.5)
    top_t = 1.25
    objs = [
        box(0.0, W, 0.0, D, H - top_t, H, pal["oak"], 0.12, M, group),
        box(1.5, W - 1.5, 1.5, 3.0, H - top_t - 3.5, H - top_t, leg_mat, 0.04, M, group),
    ]
    # Open steel sled leg on left
    objs.extend([
        box(1.2, 2.7, 1.5, D - 1.5, 0.0, 1.1, leg_mat, 0.05, M, group),
        box(1.2, 2.7, 1.5, 3.0, 1.1, H - top_t, leg_mat, 0.05, M, group),
        box(1.2, 2.7, D - 3.0, D - 1.5, 1.1, H - top_t, leg_mat, 0.05, M, group),
    ])
    if W >= 42.0:
        # Right drawer pedestal
        pw = min(16.0, W * 0.28)
        pu0, pu1 = W - pw - 0.8, W - 0.8
        objs.append(box(pu0 + 0.5, pu1 - 0.5, 1.5, D - 1.5, 0.0, 2.0, pal["toe"], 0.0, M, group))
        objs.append(box(pu0, pu1, 1.0, D - 1.8, 2.0, H - top_t, leg_mat, 0.05, M, group))
        dh = (H - top_t - 2.6) / 2.0
        for i in range(2):
            z0 = 2.2 + i * (dh + 0.2)
            objs.extend(cabinet_drawer_front(M, pu0 + 0.25, pu1 - 0.25, D - 1.8, D - 1.0, z0, z0 + dh, leg_mat, pal["rim"], group))
    else:
        objs.extend([
            box(W - 2.7, W - 1.2, 1.5, D - 1.5, 0.0, 1.1, leg_mat, 0.05, M, group),
            box(W - 2.7, W - 1.2, 1.5, 3.0, 1.1, H - top_t, leg_mat, 0.05, M, group),
            box(W - 2.7, W - 1.2, D - 3.0, D - 1.5, 1.1, H - top_t, leg_mat, 0.05, M, group),
        ])
    return objs


@register_part("office_chair", (25.0, 25.0, 40.0), (True, True, True), extra_params=("color",))
def build_office_chair(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import box, disc, soft, tube

    pal, M = pal_and_frame(M)
    W, D, H = size
    up_mat = color_mat(pal, "mesh", color, "office_chair", r=0.80)
    cu, cv = W / 2.0, D * 0.54
    seat_z = min(18.5, H * 0.46)
    r_base = min(W, D) * 0.42

    objs = [disc((cu, cv, 2.0), 1.4, seat_z - 2.2, pal["chrome"], "Z", 0.05, M=M, group=group)]
    for i in range(5):
        ang = 2.0 * math.pi * i / 5.0
        wx, wy = cu + r_base * math.cos(ang), cv + r_base * math.sin(ang)
        objs.append(tube([(cu, cv, 2.4), (wx, wy, 1.8)], 0.52, pal["chrome"], M=M, group=group))
        objs.append(disc((wx, wy, 0.9), 0.9, 1.1, pal["dark"], (math.sin(ang), -math.cos(ang), 0.0), 0.1, M=M, group=group))

    # Seat cushion + spine + ergonomic backrest
    seat_w = min(20.0, W - 4.0)
    seat_d = min(19.0, D - 5.0)
    objs.append(soft((cu, cv, seat_z + 1.2), (seat_w, seat_d, 2.8), up_mat, 0.08, 0.0, 6.0, 1.5, M=M, group=group))
    objs.append(tube([(cu, cv, seat_z - 0.5), (cu, 2.6, seat_z + 1.0), (cu, 2.2, seat_z + 9.0)], 0.65, pal["dark"], M=M, group=group))
    back_z0 = seat_z + 4.5
    objs.append(soft((cu, 2.8, 0.5 * (back_z0 + H)), (seat_w * 0.92, 2.4, H - back_z0), up_mat, 0.08, 0.04, 6.0, 3.3, M=M, group=group))
    # T-armrests
    arm_z = seat_z + 7.5
    for side_u in (cu - seat_w * 0.5 - 0.8, cu + seat_w * 0.5 + 0.8):
        objs.append(tube([(side_u, cv, seat_z + 0.5), (side_u, cv, arm_z)], 0.42, pal["dark"], M=M, group=group))
        objs.append(box(side_u - 1.1, side_u + 1.1, cv - 4.5, cv + 4.5, arm_z - 0.5, arm_z + 0.7, pal["dark"], 0.2, M, group))
    return objs


@register_part("floor_lamp", (16.0, 16.0, 62.0), (True, True, True), light=True, extra_params=("color",))
def build_floor_lamp(size, M=None, group=None, light_group=None, color: str | None = None, **_params):
    from ._geo import disc, soft, tube

    pal, M = pal_and_frame(M)
    W, D, H = size
    stem_mat = color_mat(pal, "dark", color, "flamp_stem", r=0.25, metal=0.8)
    s_mat = shade_mat("rs_floor_shade")
    cu, cv = W / 2.0, D / 2.0
    r_base = min(W, D) * 0.36
    r_shade = min(W, D) * 0.47
    sh_h = min(11.5, H * 0.22)
    sh_z0 = H - sh_h

    objs = [
        disc((cu, cv, 0.0), r_base, 1.1, stem_mat, "Z", 0.15, M=M, group=group),
        tube([(cu, cv, 1.0), (cu, cv, sh_z0 + sh_h * 0.45)], 0.42, stem_mat, M=M, group=group),
        soft((cu, cv, sh_z0 + sh_h * 0.5), (r_shade * 2.0, r_shade * 2.0, sh_h), s_mat, 0.0, 0.08, 2.0, 0.0, open_top="ring", M=M, group=group),
        disc((cu, cv, sh_z0 + sh_h * 0.45), 1.4, 2.2, pal["lite"], "Z", 0.4, M=M, group=group),
    ]
    # Thin spider spokes from stem to shade top
    for i in range(3):
        ang = 2.0 * math.pi * i / 3.0
        objs.append(tube([(cu, cv, sh_z0 + sh_h * 0.45), (cu + r_shade * math.cos(ang), cv + r_shade * math.sin(ang), sh_z0 + sh_h * 0.65)], 0.12, stem_mat, M=M, group=group))

    lgrp = light_group if light_group is not None else group
    add_point_light("rs_floor_lamp_pt", (cu, cv, sh_z0 + sh_h * 0.5), energy=15000.0, radius=3.5, M=M, group=lgrp)
    return objs


@register_part("pendant", (14.0, 14.0, 28.0), (True, True, True), light=True, extra_params=("color",))
def build_pendant(size, M=None, group=None, light_group=None, color: str | None = None, **_params):
    from ._geo import disc, soft, tube

    pal, M = pal_and_frame(M)
    W, D, H = size
    metal_mat = color_mat(pal, "dark", color, "pendant", r=0.28, metal=0.8)
    s_mat = shade_mat("rs_pendant_shade", (0.85, 0.80, 0.72))
    cu, cv = W / 2.0, D / 2.0
    sh_h = min(9.5, H * 0.45)
    r_sh = min(W, D) * 0.47

    objs = [
        disc((cu, cv, H - 0.8), 2.4, 0.8, metal_mat, "Z", 0.1, M=M, group=group),
        tube([(cu, cv, H - 0.6), (cu, cv, sh_h * 0.9)], 0.22, pal["black"], M=M, group=group),
        disc((cu, cv, sh_h - 0.4), 1.4, 1.8, metal_mat, "Z", 0.2, M=M, group=group),
        soft((cu, cv, sh_h * 0.48), (r_sh * 2.0, r_sh * 2.0, sh_h), s_mat, 0.0, 0.45, 2.0, 0.0, open_top="ring", M=M, group=group),
        disc((cu, cv, sh_h * 0.35), 1.3, 2.0, pal["lite"], "Z", 0.5, M=M, group=group),
    ]
    lgrp = light_group if light_group is not None else group
    add_point_light("rs_pendant_pt", (cu, cv, sh_h * 0.35), energy=12000.0, radius=3.0, M=M, group=lgrp)
    add_spot_light("rs_pendant_spot", (cu, cv, sh_h * 0.25), energy=14000.0, radius=2.5, spot_deg=110.0, M=M, group=lgrp)
    return objs


@register_part("side_table", (20.0, 20.0, 22.0), (True, True, True), extra_params=("color",))
def build_side_table(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import disc, tube

    pal, M = pal_and_frame(M)
    W, D, H = size
    top_mat = color_mat(pal, "oak", color, "sidetable", r=0.38)
    leg_mat = pal["dark"]
    cu, cv = W / 2.0, D / 2.0
    r = min(W, D) * 0.49
    objs = [
        disc((cu, cv, H - 1.1), r, 1.1, top_mat, "Z", 0.14, M=M, group=group),
        disc((cu, cv, 5.2), r * 0.78, 0.7, top_mat, "Z", 0.08, M=M, group=group),
    ]
    r_leg = r * 0.72
    for i in range(4):
        ang = math.pi / 4.0 + i * math.pi / 2.0
        lu, lv = cu + r_leg * math.cos(ang), cv + r_leg * math.sin(ang)
        objs.append(tube([(lu, lv, 0.0), (cu + r_leg * 0.85 * math.cos(ang), cv + r_leg * 0.85 * math.sin(ang), H - 1.0)], 0.48, leg_mat, M=M, group=group))
    return objs


@register_part("rug", (60.0, 84.0, 0.35), (True, True, False), solid=False, extra_params=("color",))
def build_rug(size, M=None, group=None, color: str | None = None, **_params):
    from ._geo import box, bumpy, hex_to_linear, mat

    pal, M = pal_and_frame(M)
    W, D, H = size
    base_rgb = hex_to_linear(color) if color else (0.45, 0.41, 0.36)
    rug_mat = bumpy(mat("rs_rug_main", base_rgb, 0.96), 8.0, 0.06, 0.7)
    border_rgb = tuple(max(0.02, c * 0.65) for c in base_rgb)
    border_mat = bumpy(mat("rs_rug_border", border_rgb, 0.96), 8.0, 0.06, 0.7)
    bw = min(3.5, W * 0.08, D * 0.08)
    return [
        box(0.0, W, 0.0, D, 0.0, H * 0.85, border_mat, 0.06, M, group),
        box(bw, W - bw, bw, D - bw, 0.02, H, rug_mat, 0.04, M, group),
    ]


@register_part("picture_frame", (24.0, 1.5, 30.0), (True, True, True), extra_params=("color",))
def build_picture_frame(size, M=None, group=None, color: str | None = None, **_params):
    import numpy as np
    from ._geo import box, make_image, mapped_local, mat

    pal, M = pal_and_frame(M)
    W, D, H = size
    frame_mat = color_mat(pal, "dark", color, "picframe", r=0.35)
    fw = min(1.4, W * 0.12, H * 0.12)
    mw = min(2.2, (W - 2 * fw) * 0.18, (H - 2 * fw) * 0.18)

    # Simple warm minimalist abstract canvas
    im = np.zeros((64, 64, 3), np.float32)
    im[:, :] = np.array([0.62, 0.56, 0.48], np.float32)
    im[12:42, 10:36] = np.array([0.24, 0.30, 0.34], np.float32)
    im[24:54, 26:52] = np.array([0.52, 0.36, 0.24], np.float32)
    art_mat = mat("rs_pic_art", (0.5, 0.45, 0.4), 0.65)
    tex = mapped_local(art_mat, make_image("rs_pic_img", im), "X", "Z", max(1.0, W - 2 * (fw + mw)), max(1.0, H - 2 * (fw + mw)), fw + mw)
    art_mat.node_tree.links.new(tex.outputs[0], art_mat.node_tree.nodes["Principled BSDF"].inputs["Base Color"])

    return [
        # Outer frame rails
        box(0.0, fw, 0.0, D, 0.0, H, frame_mat, 0.08, M, group),
        box(W - fw, W, 0.0, D, 0.0, H, frame_mat, 0.08, M, group),
        box(fw, W - fw, 0.0, D, H - fw, H, frame_mat, 0.08, M, group),
        box(fw, W - fw, 0.0, D, 0.0, fw, frame_mat, 0.08, M, group),
        # Off-white mat board & recessed art
        box(fw, W - fw, 0.0, D * 0.55, fw, H - fw, pal["white"], 0.02, M, group),
        box(fw + mw, W - fw - mw, D * 0.55, D * 0.72, fw + mw, H - fw - mw, art_mat, 0.0, M, group),
    ]


@register_part("ceiling_can", (6.5, 6.5, 0.5), (False, False, False), solid=False, light=True, ceiling_mounted=True)
def build_ceiling_can(size, x: float = 0.0, y: float = 0.0, ceiling: float = 96.0, group=None, **_params):
    import bpy
    from ._geo import disc, link

    pal, _ = pal_and_frame(None)
    dome_mat = emissive_mat("rs_lampdome", (0.9, 0.9, 0.9), (1.0, 0.86, 0.68), strength=6.0, roughness=0.5, reuse=True)
    objs = [
        disc((x, y, ceiling - 0.25), 3.25, 0.25, pal["white"], "Z", 0.06, group=group),
        disc((x, y, ceiling - 0.35), 2.45, 0.22, pal["dark"], "Z", 0.04, group=group),
        disc((x, y, ceiling - 0.42), 2.15, 0.15, dome_mat, "Z", 0.02, group=group),
    ]
    add_spot_light("rs_can_spot", (x, y, ceiling - 1.2), energy=16000.0, radius=2.5, spot_deg=110.0, blend=0.6, group=group)
    ad = bpy.data.lights.new("rs_can_area", "AREA")
    ad.shape = "DISK"
    ad.size = 5.0
    ad.energy = 20000.0
    ad.color = (1.0, 0.90, 0.79)
    ar = bpy.data.objects.new("rs_can_area", ad)
    link(ar, group)
    ar.location = (x, y, ceiling - 0.8)
    ar.visible_camera = False
    ar.visible_glossy = False
    return objs


@register_finish("carpet")
def build_carpet(color: str = "#7b766e", name: str = "carpet"):
    import numpy as np
    from ._geo import bumpy, hex_to_linear, make_image, mapped_local, mat

    base_rgb = np.array(hex_to_linear(color), np.float32)
    rg = np.random.default_rng(19)
    im = base_rgb * rg.uniform(0.90, 1.10, (256, 256, 1)).astype(np.float32)
    im = np.clip(im, 0.01, 1.0)
    m = mat(name, tuple(float(c) for c in base_rgb), 0.96)
    tex = mapped_local(m, make_image(f"{name}_pile", im), "X", "Y", 24.0, 24.0)
    m.node_tree.links.new(tex.outputs[0], m.node_tree.nodes["Principled BSDF"].inputs["Base Color"])
    return bumpy(m, 14.0, 0.08, 0.75, 4.0)


@register_finish("wood_panel")
def build_wood_panel(wall, openings, *, z_from: float, z_to: float, panel: float = 12.0,
                     color: str = "#3e2b1d", trim: bool = True, base_height: float = 3.5,
                     group: list | None = None):
    """Vertical dark wood panels with grooves and optional base/cap/side trim."""
    import numpy as np
    from ._geo import box, hex_to_linear, make_image, mapped_local, mat, wall_grid_rects

    base_rgb = np.array(hex_to_linear(color), np.float32)
    h_span = max(z_to - z_from, 1.0)
    px = 16
    w_px = max(int(round(wall.length * px)), 8)
    h_px = 128
    pitch = max(float(panel), 4.0)

    rg = np.random.default_rng(23)
    u_vals = np.arange(w_px, dtype=np.float32) / px
    q = u_vals % pitch
    seam = q < 0.16
    tone = rg.uniform(0.88, 1.10, 48)[(u_vals // pitch).astype(int) % 48]
    # Vertical wood grain along h_px
    grain = rg.normal(0.0, 0.04, (h_px, w_px)).astype(np.float32)
    c = np.where(seam[None, :, None], base_rgb * 0.25, base_rgb * tone[None, :, None])
    c = np.clip(c * (1.0 + grain[..., None]), 0.008, 1.0)
    H_ = np.repeat(np.clip(np.minimum(q - 0.08, (pitch - 0.08) - q) / 0.14, 0.0, 1.0)[None, :], h_px, 0).astype(np.float32)

    m = mat(f"rs_wpanel_{wall.id}", tuple(float(x) for x in base_rgb), 0.42)
    nt = m.node_tree
    nodes = nt.nodes
    tc = mapped_local(m, make_image(f"wp_c_{wall.id}", c), "X", "Z", wall.length, h_span, z_from)
    th = mapped_local(m, make_image(f"wp_h_{wall.id}", H_), "X", "Z", wall.length, h_span, z_from)
    b = nodes.new("ShaderNodeBump")
    b.inputs["Distance"].default_value = 0.12
    nt.links.new(th.outputs[0], b.inputs["Height"])
    nt.links.new(b.outputs[0], nodes["Principled BSDF"].inputs["Normal"])
    nt.links.new(tc.outputs[0], nodes["Principled BSDF"].inputs["Base Color"])

    M = wall_matrix(wall)
    objs = []
    panel_z0 = z_from + base_height if (trim and z_from < base_height) else z_from
    for u0, u1, za, zb in wall_grid_rects(wall.length, panel_z0, z_to, openings):
        objs.append(box(u0, u1, 0.0, 0.4, za, zb, m, 0.0, M, group))

    if trim:
        trim_mat = mat(f"rs_wp_trim_{wall.id}", tuple(float(c_v) for c_v in base_rgb * 0.92), 0.36)
        if panel_z0 > z_from:
            for u0, u1, za, zb in wall_grid_rects(wall.length, z_from, panel_z0, openings):
                objs.append(box(u0, u1, 0.0, 0.9, za, zb, trim_mat, 0.06, M, group))
        cap_h = 1.8
        if z_to - cap_h > panel_z0:
            for u0, u1, za, zb in wall_grid_rects(wall.length, z_to - cap_h, z_to, openings):
                objs.append(box(u0, u1, 0.0, 1.15, za, zb, trim_mat, 0.05, M, group))
        # Vertical batten/edge stiles at wall ends
        side_z1 = z_to - cap_h
        if side_z1 > panel_z0:
            for u0, u1, za, zb in wall_grid_rects(1.5, panel_z0, side_z1, openings):
                objs.append(box(u0, u1, 0.0, 1.0, za, zb, trim_mat, 0.04, M, group))
            right_ops = [(max(0.0, o0 - (wall.length - 1.5)), max(0.0, o1 - (wall.length - 1.5)), oz0, oz1)
                         for o0, o1, oz0, oz1 in openings]
            for u0, u1, za, zb in wall_grid_rects(1.5, panel_z0, side_z1, right_ops):
                objs.append(box(wall.length - 1.5 + u0, wall.length - 1.5 + u1, 0.0, 1.0, za, zb, trim_mat, 0.04, M, group))
    return objs
