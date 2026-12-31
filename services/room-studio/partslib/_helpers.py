"""Shared internal geometry, material, and light helpers for partslib modules."""
from __future__ import annotations

import math


def pal_and_frame(M_world):
    from mathutils import Matrix
    from partslib._geo import get_palette

    return get_palette(), (M_world if M_world is not None else Matrix())


def color_mat(pal: dict, fallback_key: str, color: str | None, prefix: str,
              *, r: float = 0.42, metal: float = 0.0, coat: float = 0.0):
    if color:
        from partslib._geo import hex_to_linear, mat

        return mat(f"rs_{prefix}_{color.lstrip('#')}", hex_to_linear(color), r, metal, coat)
    return pal[fallback_key]


def wall_matrix(wall):
    from mathutils import Matrix

    return Matrix((
        (wall.u[0], wall.v[0], 0.0, wall.start[0]),
        (wall.u[1], wall.v[1], 0.0, wall.start[1]),
        (0.0, 0.0, 1.0, 0.0),
        (0.0, 0.0, 0.0, 1.0),
    ))


def clear_glass_mat(name: str = "rs_clear_glass"):
    import bpy
    from partslib._geo import mat

    existing = bpy.data.materials.get(name)
    if existing is not None:
        return existing
    m = mat(name, (0.86, 0.93, 0.93), r=0.04, coat=0.4)
    bsdf = m.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Transmission Weight"].default_value = 0.88
    bsdf.inputs["IOR"].default_value = 1.48
    return m


def emissive_mat(name: str, base_color: tuple[float, float, float],
                 em_color: tuple[float, float, float], strength: float = 4.0,
                 roughness: float = 0.3, *, reuse: bool = False):
    import bpy
    from partslib._geo import mat

    if reuse:
        existing = bpy.data.materials.get(name)
        if existing is not None:
            return existing
    m = mat(name, base_color, roughness)
    bsdf = m.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Emission Color"].default_value = (*em_color, 1.0)
    bsdf.inputs["Emission Strength"].default_value = strength
    return m


def shade_mat(name: str = "rs_shade", color: tuple[float, float, float] = (0.82, 0.78, 0.72)):
    from partslib._geo import mat

    m = mat(name, color, 0.85)
    bsdf = m.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Subsurface Weight"].default_value = 0.45
    bsdf.inputs["Transmission Weight"].default_value = 0.25
    return m


def add_point_light(name: str, loc: tuple[float, float, float], *,
                    energy: float = 14000.0, radius: float = 3.0,
                    color: tuple[float, float, float] = (1.0, 0.86, 0.66),
                    M=None, group: list | None = None):
    import bpy
    from partslib._geo import link

    ld = bpy.data.lights.new(name, "POINT")
    ld.shadow_soft_size = radius
    ld.energy = energy
    ld.color = color
    obj = bpy.data.objects.new(name, ld)
    link(obj, group)
    if M is not None:
        from mathutils import Vector

        obj.location = M @ Vector(loc)
    else:
        obj.location = loc
    obj.visible_camera = False
    obj.visible_glossy = False
    return obj


def add_spot_light(name: str, loc: tuple[float, float, float], *,
                   energy: float = 16000.0, radius: float = 2.5,
                   spot_deg: float = 100.0, blend: float = 0.5,
                   color: tuple[float, float, float] = (1.0, 0.89, 0.75),
                   M=None, group: list | None = None):
    import bpy
    from partslib._geo import link

    ld = bpy.data.lights.new(name, "SPOT")
    ld.shadow_soft_size = radius
    ld.energy = energy
    ld.spot_size = math.radians(spot_deg)
    ld.spot_blend = blend
    ld.color = color
    obj = bpy.data.objects.new(name, ld)
    link(obj, group)
    if M is not None:
        from mathutils import Matrix

        obj.matrix_world = M @ Matrix.Translation(loc)
    else:
        obj.location = loc
    obj.visible_camera = False
    obj.visible_glossy = False
    return obj


def faucet_geo(u: float, v: float, z: float, m, M, group: list | None = None,
               *, scale: float = 1.0, pullout: bool = False):
    """Build a curved chrome/metal faucet at local (u, v, z) facing +v."""
    from partslib._geo import disc, tube

    s = scale
    objs = [
        disc((u, v, z), 1.15 * s, 0.4 * s, m, "Z", 0.12 * s, M=M, group=group),
        tube([(u, v, z + 0.25 * s), (u, v, z + 4.4 * s)], 0.72 * s, m, M=M, group=group),
        tube([
            (u, v, z + 3.2 * s),
            (u, v + 0.4 * s, z + 7.2 * s),
            (u, v + 3.2 * s, z + 9.2 * s),
            (u, v + 6.2 * s, z + 8.4 * s),
            (u, v + 7.4 * s, z + 6.2 * s),
        ], 0.48 * s, m, M=M, group=group),
        tube([
            (u + 0.55 * s, v, z + 3.4 * s),
            (u + 1.8 * s, v, z + 3.9 * s),
            (u + 2.8 * s, v + 0.25 * s, z + 5.6 * s),
        ], 0.32 * s, m, M=M, group=group),
    ]
    if pullout:
        objs.append(tube(
            [(u, v + 6.5 * s, z + 7.9 * s), (u, v + 7.6 * s, z + 5.7 * s)],
            0.66 * s, m, M=M, group=group,
        ))
    return objs


def cabinet_drawer_front(M, u0: float, u1: float, v0: float, v1: float,
                         z0: float, z1: float, cab_mat, pull_mat,
                         group: list | None = None):
    """Shaker-style drawer front with a horizontal bar pull."""
    from partslib._geo import box, shaker_door

    objs = [shaker_door(M, u0, u1, v0, v1, z0, z1, cab_mat, pull_mat, "none", group)]
    cu = 0.5 * (u0 + u1)
    cz = 0.5 * (z0 + z1)
    pw = min(5.5, (u1 - u0) * 0.35)
    objs.append(box(cu - pw / 2.0, cu - pw / 2.0 + 0.35, v1, v1 + 0.65, cz - 0.2, cz + 0.2, pull_mat, 0.03, M, group))
    objs.append(box(cu + pw / 2.0 - 0.35, cu + pw / 2.0, v1, v1 + 0.65, cz - 0.2, cz + 0.2, pull_mat, 0.03, M, group))
    objs.append(box(cu - pw / 2.0 - 0.3, cu + pw / 2.0 + 0.3, v1 + 0.6, v1 + 1.0, cz - 0.25, cz + 0.25, pull_mat, 0.06, M, group))
    return objs


def sink_countertop(M, W: float, D: float, z0: float, z1: float,
                    bowl_w: float, bowl_d: float, bowl_depth: float,
                    top_mat, bowl_mat, drain_mat, faucet_mat,
                    group: list | None = None, *, pullout: bool = False):
    """Build a 4-piece bevelled counter deck around a recessed sink bowl with drain and faucet."""
    from partslib._geo import box, disc, get_palette, tub

    bw = min(bowl_w, W - 4.0)
    bd = min(bowl_d, D - 6.0)
    bu0, bu1 = (W - bw) / 2.0, (W + bw) / 2.0
    bv0 = max(3.6, (D - bd) * 0.58)
    bv1 = bv0 + bd
    objs = [
        box(0.0, bu0, 0.0, D, z0, z1, top_mat, 0.08, M, group),
        box(bu1, W, 0.0, D, z0, z1, top_mat, 0.08, M, group),
        box(bu0, bu1, 0.0, bv0, z0, z1, top_mat, 0.08, M, group),
        box(bu0, bu1, bv1, D, z0, z1, top_mat, 0.08, M, group),
        tub(bu0 - 0.4, bu1 + 0.4, bv0 - 0.4, bv1 + 0.4, z1 - bowl_depth, z1 - 0.05,
            bowl_mat, lip=0.9, deck=0.0, taper=1.2, M=M, group=group),
        disc((W / 2.0, 0.5 * (bv0 + bv1), z1 - bowl_depth + 0.62), 1.1, 0.08, drain_mat, "Z", 0.02, M=M, group=group),
        disc((W / 2.0, 0.5 * (bv0 + bv1), z1 - bowl_depth + 0.64), 0.55, 0.1, get_palette()["hole"], "Z", 0.0, M=M, group=group),
    ]
    objs.extend(faucet_geo(W / 2.0, min(bv0 * 0.55, 2.5), z1, faucet_mat, M, group, scale=0.85 if pullout else 0.72, pullout=pullout))
    return objs

