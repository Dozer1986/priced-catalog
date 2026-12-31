"""Build a Blender scene from validated room.json and design.json data."""
from __future__ import annotations

import math
from typing import Any

import bpy
import bmesh
from mathutils import Matrix, Vector, geometry

from partslib import FINISHES, PARTS
from partslib._geo import box, disc, get_palette, hex_to_linear, link, mat, prism, tube, wall_grid_rects
from schema import WallGeom, validate_design, validate_room

WALL_THICKNESS = 4.5


def wall_matrix(wall: WallGeom, at: float = 0.0, depth: float = 0.0, z: float = 0.0) -> Matrix:
    """Right-handed 4x4 matrix placing local (u, v, z) into world coordinates."""
    ox, oy, oz = wall.to_world(at, depth, z)
    return Matrix((
        (wall.u[0], wall.v[0], 0.0, ox),
        (wall.u[1], wall.v[1], 0.0, oy),
        (0.0, 0.0, 1.0, oz),
        (0.0, 0.0, 0.0, 1.0),
    ))


def _line_intersect_2d(p1, d1, p2, d2):
    det = d1[0] * d2[1] - d1[1] * d2[0]
    if abs(det) < 1e-6:
        return None
    dx, dy = p2[0] - p1[0], p2[1] - p1[1]
    t = (dx * d2[1] - dy * d2[0]) / det
    return (p1[0] + t * d1[0], p1[1] + t * d1[1])


def _outer_polygon(walls: list[WallGeom], thickness: float = WALL_THICKNESS) -> list[tuple[float, float]]:
    """Compute mitered outer corners for a closed wall polygon."""
    n = len(walls)
    outer: list[tuple[float, float]] = []
    for i in range(n):
        w_prev = walls[(i - 1) % n]
        w_curr = walls[i]
        p_prev = (w_prev.start[0] - w_prev.v[0] * thickness, w_prev.start[1] - w_prev.v[1] * thickness)
        p_curr = (w_curr.start[0] - w_curr.v[0] * thickness, w_curr.start[1] - w_curr.v[1] * thickness)
        hit = _line_intersect_2d(p_prev, w_prev.u, p_curr, w_curr.u)
        if hit is None or math.hypot(hit[0] - w_curr.start[0], hit[1] - w_curr.start[1]) > 3.5 * thickness:
            hit = (
                w_curr.start[0] - 0.5 * (w_prev.v[0] + w_curr.v[0]) * thickness,
                w_curr.start[1] - 0.5 * (w_prev.v[1] + w_curr.v[1]) * thickness,
            )
        outer.append(hit)
    return outer


def _build_polygon_slab(pts_2d: list[tuple[float, float]], z0: float, z1: float,
                        material, name: str, group: list):
    """Build an extruded solid slab for any simple closed 2D polygon (convex or concave)."""
    tris = geometry.tessellate_polygon([pts_2d])
    bm = bmesh.new()
    bot = [bm.verts.new((x, y, z0)) for x, y in pts_2d]
    top = [bm.verts.new((x, y, z1)) for x, y in pts_2d]
    for a, b, c in tris:
        bm.faces.new((bot[c], bot[b], bot[a]))
        bm.faces.new((top[a], top[b], top[c]))
    n = len(pts_2d)
    for i in range(n):
        j = (i + 1) % n
        bm.faces.new((bot[i], bot[j], top[j], top[i]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    o = bpy.data.objects.new(name, me)
    link(o, group)
    me.materials.append(material)
    return o


def _build_ceiling_material(color_hex: str):
    m = mat("rs_ceiling", hex_to_linear(color_hex), 0.95)
    nt = m.node_tree
    nodes = nt.nodes
    g = nodes.new("ShaderNodeTexCoord")
    no = nodes.new("ShaderNodeTexNoise")
    no.inputs["Scale"].default_value = 0.75
    no.inputs["Detail"].default_value = 4.0
    no.inputs["Distortion"].default_value = 1.2
    rp = nodes.new("ShaderNodeValToRGB")
    rp.color_ramp.elements[0].position = 0.47
    rp.color_ramp.elements[1].position = 0.55
    bu = nodes.new("ShaderNodeBump")
    bu.inputs["Distance"].default_value = 0.08
    bu.inputs["Strength"].default_value = 0.45
    for src, dst in (
        (g.outputs["Object"], no.inputs["Vector"]),
        (no.outputs[0], rp.inputs[0]),
        (rp.outputs[0], bu.inputs["Height"]),
        (bu.outputs[0], nodes["Principled BSDF"].inputs["Normal"]),
    ):
        nt.links.new(src, dst)
    return m


def _build_door_in_opening(M: Matrix, u0: float, u1: float, z0: float, z1: float,
                           trim_mat, steel_mat, group: list, hinge: str = "start"):
    """Build casing, jamb, six-panel door, and lever handle inside a door opening."""
    # Interior casing around opening
    for a, b, c, d in (
        (u0 - 2.4, u0, z0, z1 + 2.4),
        (u1, u1 + 2.4, z0, z1 + 2.4),
        (u0, u1, z1, z1 + 2.4),
    ):
        box(a, b, 0.0, 0.65, c, d, trim_mat, 0.12, M, group)
        box(
            a + (1.6 if a < u0 else 0.0),
            b - (1.6 if a >= u1 else 0.0),
            0.60, 0.85,
            c + (1.6 if c > z0 else 0.0),
            d,
            trim_mat, 0.08, M, group,
        )
    # Jamb inside wall thickness
    box(u0 - 0.01, u0 + 0.60, -WALL_THICKNESS - 0.1, 0.1, z0, z1, trim_mat, 0.0, M, group)
    box(u1 - 0.60, u1 + 0.01, -WALL_THICKNESS - 0.1, 0.1, z0, z1, trim_mat, 0.0, M, group)
    box(u0, u1, -WALL_THICKNESS - 0.1, 0.1, z1 - 0.60, z1 + 0.01, trim_mat, 0.0, M, group)

    # Six-panel door leaf closed inside the jamb
    du0, du1 = u0 + 0.65, u1 - 0.65
    dz0, dz1 = z0 + 0.5, z1 - 0.65
    w = du1 - du0
    s_ = min(4.6, w * 0.16)
    st = [(du0, du0 + s_), (du0 + w / 2.0 - 2.2, du0 + w / 2.0 + 2.2), (du1 - s_, du1)]
    dh = dz1 - dz0
    ra = [
        (dz0, dz0 + dh * 0.11),
        (dz0 + dh * 0.40, dz0 + dh * 0.48),
        (dz0 + dh * 0.78, dz0 + dh * 0.84),
        (dz1 - min(5.3, dh * 0.07), dz1),
    ]
    v0 = -2.2
    box(du0, du1, v0 + 0.35, v0 + 1.05, dz0, dz1, trim_mat, 0.0, M, group)
    for v1, v2 in ((v0, v0 + 0.4), (v0 + 1.0, v0 + 1.4)):
        for c, d in st:
            box(c, d, v1, v2, dz0, dz1, trim_mat, 0.1, M, group)
        for c, d in ra:
            box(du0 + 0.02, du1 - 0.02, v1 + 0.005, v2 - 0.005, c, d, trim_mat, 0.1, M, group)
        for c, d in ((st[0][1], st[1][0]), (st[1][1], st[2][0])):
            for e, f in zip(ra, ra[1:]):
                if d - c > 2.4 and f[0] - e[1] > 2.4:
                    box(c + 1.1, d - 1.1, v1 + 0.08, v2 - 0.08, e[1] + 1.1, f[0] - 1.1, trim_mat, 0.12, M, group)

    # Lever handle on interior face (opposite the hinge side)
    if hinge == "start":
        hu = du1 - 2.5
        lever_dx = -1.0
    else:
        hu = du0 + 2.5
        lever_dx = 1.0
    hz = z0 + min(36.0, dh * 0.45)
    disc((hu, v0 + 1.4, hz), 1.3, 0.35, steel_mat, "Y", 0.05, M=M, group=group)
    tube([(hu, v0 + 1.4, hz), (hu, v0 + 3.4, hz)], 0.42, steel_mat, M=M, group=group)
    tube([(hu, v0 + 3.4, hz), (hu + lever_dx * 1.5, v0 + 3.5, hz), (hu + lever_dx * 4.5, v0 + 3.3, hz)], 0.36, steel_mat, M=M, group=group)


def _build_window_in_opening(M: Matrix, u0: float, u1: float, z0: float, z1: float,
                             trim_mat, glass_mat, group: list, light_group: list):
    """Build casing, jamb, sill, sash, and soft daylight glass inside a window opening."""
    for a, b, c, d in (
        (u0 - 2.4, u0, z0 - 1.5, z1 + 2.4),
        (u1, u1 + 2.4, z0 - 1.5, z1 + 2.4),
        (u0, u1, z1, z1 + 2.4),
        (u0 - 2.8, u1 + 2.8, z0 - 1.8, z0),
    ):
        box(a, b, 0.0, 0.75, c, d, trim_mat, 0.08, M, group)
    # Jamb & sash
    box(u0, u0 + 0.75, -WALL_THICKNESS, 0.1, z0, z1, trim_mat, 0.0, M, group)
    box(u1 - 0.75, u1, -WALL_THICKNESS, 0.1, z0, z1, trim_mat, 0.0, M, group)
    box(u0, u1, -WALL_THICKNESS, 0.1, z0, z0 + 0.75, trim_mat, 0.0, M, group)
    box(u0, u1, -WALL_THICKNESS, 0.1, z1 - 0.75, z1, trim_mat, 0.0, M, group)
    # Mid horizontal rail
    zm = 0.5 * (z0 + z1)
    box(u0 + 0.75, u1 - 0.75, -2.5, -1.5, zm - 0.5, zm + 0.5, trim_mat, 0.05, M, group)
    # Frosted daylit glass pane
    box(u0 + 0.75, u1 - 0.75, -2.2, -1.9, z0 + 0.75, z1 - 0.75, glass_mat, 0.0, M, group)

    # Gentle daylight area light entering from the window
    ld = bpy.data.lights.new("rs_win_daylight", "AREA")
    ld.shape = "RECTANGLE"
    ld.size = max(1.0, u1 - u0 - 2.0)
    ld.size_y = max(1.0, z1 - z0 - 2.0)
    ld.energy = 2800.0
    ld.color = (0.95, 0.97, 1.0)
    lo = bpy.data.objects.new("rs_win_daylight", ld)
    link(lo, light_group)
    lo.matrix_world = M @ Matrix.Translation(((u0 + u1) / 2.0, -0.5, zm)) @ Matrix.Rotation(-math.pi / 2, 4, "X")
    lo.visible_camera = False
    lo.visible_glossy = False


def build_scene(room: dict[str, Any], design: dict[str, Any] | None = None) -> dict[str, Any]:
    """Reset Blender and build all geometry, finishes, lights, and option groups."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.max_bounces = 8
    sc.cycles.transparent_max_bounces = 32
    sc.cycles.sample_clamp_indirect = 12
    sc.view_settings.view_transform = "Raw"

    wd = bpy.data.worlds.new("rs_world")
    sc.world = wd
    wd.use_nodes = True
    wd.node_tree.nodes["Background"].inputs[1].default_value = 0.0

    if design is not None:
        validate_design(design, room)
        walls = validate_room(room)
    else:
        walls = validate_room(room)

    walls_by_id = {w.id: w for w in walls}
    ceiling = float(room["ceiling"]["value"])
    pal = get_palette()
    groups: dict[str, list[Any]] = {"shell": [], "room_lights": []}

    surfaces = room["surfaces"]
    wall_mat = FINISHES[surfaces["walls"]["finish"]].build(
        color=surfaces["walls"].get("color", "#cdbfa6"), name="rs_wall_paint"
    )
    floor_mat = FINISHES[surfaces["floor"]["finish"]].build(
        color=surfaces["floor"].get("color", "#8a6b4d"), name="rs_floor"
    )
    ceil_mat = _build_ceiling_material(surfaces["ceiling"].get("color", "#e8e4dc"))
    base_cfg = surfaces["base"]
    base_color = base_cfg.get("color", "#f0eee8")
    base_height = float(base_cfg.get("height", 3.25))
    trim_mat = mat("rs_trim_casing", hex_to_linear(base_color), 0.35)

    win_glass = mat("rs_win_glass", (0.9, 0.94, 1.0), 0.1)
    wg_bsdf = win_glass.node_tree.nodes["Principled BSDF"]
    wg_bsdf.inputs["Emission Color"].default_value = (0.96, 0.98, 1.0, 1.0)
    wg_bsdf.inputs["Emission Strength"].default_value = 3.2

    outer_poly = _outer_polygon(walls, WALL_THICKNESS)
    _build_polygon_slab(outer_poly, -4.0, 0.0, floor_mat, "rs_floor_slab", groups["shell"])
    _build_polygon_slab(outer_poly, ceiling, ceiling + 4.0, ceil_mat, "rs_ceil_slab", groups["shell"])

    openings_by_wall: dict[str, list[tuple[float, float, float, float]]] = {}
    for op in room.get("openings", []):
        openings_by_wall.setdefault(op["wall"], []).append(
            (float(op["at"]), float(op["at"]) + float(op["width"]),
             float(op.get("z", 0.0)), float(op.get("z", 0.0)) + float(op["height"]))
        )

    n_walls = len(walls)
    for idx, w in enumerate(walls):
        M = wall_matrix(w)
        wall_ops = openings_by_wall.get(w.id, [])
        o_start = w.world_to_local(outer_poly[idx][0], outer_poly[idx][1])
        o_end = w.world_to_local(outer_poly[(idx + 1) % n_walls][0], outer_poly[(idx + 1) % n_walls][1])

        for u0, u1, z0, z1 in wall_grid_rects(w.length, 0.0, ceiling, wall_ops):
            p_out0 = (o_start[0], o_start[1]) if u0 <= 1e-4 else (u0, -WALL_THICKNESS)
            p_out1 = (o_end[0], o_end[1]) if u1 >= w.length - 1e-4 else (u1, -WALL_THICKNESS)
            pts = [(u0, 0.0), (u1, 0.0), p_out1, p_out0]
            prism(pts, z0, z1, wall_mat, 0.0, M, groups["shell"])

        # Baseboard along wall, stopping at openings
        FINISHES[base_cfg["finish"]].build(
            w, wall_ops, color=base_color, height=base_height, group=groups["shell"]
        )

        # Door / window details inside cut openings
        for op in room.get("openings", []):
            if op["wall"] != w.id:
                continue
            u0 = float(op["at"])
            u1 = u0 + float(op["width"])
            z0 = float(op.get("z", 0.0))
            z1 = z0 + float(op["height"])
            if op["kind"] == "door":
                _build_door_in_opening(M, u0, u1, z0, z1, trim_mat, pal["steel"], groups["shell"], op.get("hinge", "start"))
            elif op["kind"] == "window":
                _build_window_in_opening(M, u0, u1, z0, z1, trim_mat, win_glass, groups["shell"], groups["room_lights"])

    # Room things
    for th in room.get("things", []):
        tid = th["id"]
        spec = PARTS[th["part"]]
        w = walls_by_id[th["wall"]]
        size = tuple(float(x) for x in th.get("size", spec.default_size))
        M = wall_matrix(w, float(th["at"]), 0.0, float(th["z"]))
        grp = groups.setdefault(f"thing:{tid}", [])
        extra = {k: th[k] for k in spec.extra_params if k in th}
        spec.build(size, M=M, group=grp, at=float(th["at"]), wall_length=w.length, **extra)

    # Room ceiling lights
    for lt in room.get("lights", []):
        spec = PARTS[lt["part"]]
        spec.build(
            spec.default_size,
            x=float(lt["x"]),
            y=float(lt["y"]),
            ceiling=ceiling,
            group=groups["room_lights"],
        )

    # Design options (finishes, parts, lights)
    if design is not None:
        for opt in design.get("options", []):
            oid = opt["id"]
            if opt.get("finish"):
                fin = opt["finish"]
                w = walls_by_id[fin["wall"]]
                wall_ops = openings_by_wall.get(w.id, [])
                grp = groups.setdefault(f"fin:{oid}", [])
                kwargs = {k: v for k, v in fin.items() if k not in ("kind", "wall", "from", "to")}
                FINISHES[fin["kind"]].build(
                    w, wall_ops, z_from=float(fin["from"]), z_to=float(fin["to"]), group=grp, **kwargs
                )
            if opt.get("parts"):
                grp = groups.setdefault(f"opt:{oid}", [])
                has_light = any(PARTS[p["part"]].light for p in opt["parts"])
                lgrp = groups.setdefault(f"light:{oid}", []) if has_light else None
                for p in opt["parts"]:
                    spec = PARTS[p["part"]]
                    w = walls_by_id[p["wall"]]
                    size = tuple(float(x) for x in p.get("size", spec.default_size))
                    M = wall_matrix(w, float(p["at"]), 0.0, float(p["z"]))
                    extra = {k: p[k] for k in spec.extra_params if k in p}
                    if spec.light:
                        spec.build(size, M=M, group=grp, light_group=lgrp, at=float(p["at"]), wall_length=w.length, **extra)
                    else:
                        spec.build(size, M=M, group=grp, at=float(p["at"]), wall_length=w.length, **extra)

    return {
        "scene": sc,
        "groups": groups,
        "walls": walls,
        "ceiling": ceiling,
    }
