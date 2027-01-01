"""Render a live-room scene list JSON to a PNG with Blender Cycles."""
from __future__ import annotations

import argparse
import json
import math
import re
import time
from pathlib import Path

import bmesh
import bpy
from mathutils import Matrix, Vector

V = lambda x, y, z: Vector((x, -y, z))

GRAIN_PRESETS = {
    "wood": (0.5, (0.12, 2.2, 2.2), 0.24, 0.005),
    "carpet": (5.5, (1.0, 1.0, 1.0), 0.55, 0.10),
    "cloth": (3.2, (1.4, 1.4, 1.4), 0.12, 0.03),
}

_HEX_RE = re.compile(r"^#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$")


def hex_to_linear(hex_str: str) -> tuple[float, float, float]:
    m = _HEX_RE.match(hex_str.strip())
    if not m:
        raise ValueError(f"Invalid hex color: {hex_str!r}")
    raw = m.group(1)
    if len(raw) == 3:
        raw = "".join(c * 2 for c in raw)
    out = []
    for i in (0, 2, 4):
        c = int(raw[i : i + 2], 16) / 255.0
        out.append(((c + 0.055) / 1.055) ** 2.4 if c > 0.04045 else c / 12.92)
    return (out[0], out[1], out[2])


def load_materials(path: Path | None = None) -> dict[str, dict]:
    if path is None:
        here = Path(__file__).resolve().parent / "materials.json"
        path = here if here.exists() else Path.cwd() / "materials.json"
    if not path.exists():
        raise FileNotFoundError(f"materials.json not found at {path}")
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("materials.json must be a JSON object")
    return data


class MaterialCache:
    def __init__(self, defs: dict[str, dict]) -> None:
        self.defs = defs
        self._cache: dict[tuple[str, str], bpy.types.Material] = {}

    def get(self, spec: str) -> bpy.types.Material:
        if not isinstance(spec, str) or not spec:
            raise ValueError(f"Invalid material spec: {spec!r}")
        if ":" in spec:
            base, color_override = spec.split(":", 1)
            if not _HEX_RE.match(color_override.strip()):
                raise ValueError(f"Invalid color override in material: {spec!r}")
        else:
            base, color_override = spec, None
        if base not in self.defs:
            raise ValueError(f"Unknown material: {spec!r}")
        info = self.defs[base]
        color_hex = (color_override or info["color"]).strip().lower()
        key = (base, color_hex)
        if key in self._cache:
            return self._cache[key]

        rgb = hex_to_linear(color_hex)
        m = bpy.data.materials.new(f"{base}_{color_hex.lstrip('#')}")
        m.use_nodes = True
        nt = m.node_tree
        nodes = nt.nodes
        bsdf = nodes["Principled BSDF"]
        bsdf.inputs["Base Color"].default_value = (*rgb, 1.0)
        bsdf.inputs["Roughness"].default_value = float(info.get("rough", 0.5))
        bsdf.inputs["Metallic"].default_value = float(info.get("metal", 0.0))

        glow = float(info.get("glow", 0.0))
        if glow > 0.0:
            bsdf.inputs["Emission Color"].default_value = (*rgb, 1.0)
            bsdf.inputs["Emission Strength"].default_value = glow

        if base == "glass":
            # Low alpha with coat keeps window/cabinet glass reflective while letting daylight pass cleanly.
            bsdf.inputs["Alpha"].default_value = 0.22
            bsdf.inputs["Coat Weight"].default_value = 0.4

        grain = info.get("grain")
        if grain is not None:
            if grain not in GRAIN_PRESETS:
                raise ValueError(f"Unknown grain {grain!r} for material {spec!r}")
            scale, stretch, amt, bump_dist = GRAIN_PRESETS[grain]
            tex_coord = nodes.new("ShaderNodeTexCoord")
            mul = nodes.new("ShaderNodeVectorMath")
            mul.operation = "MULTIPLY"
            mul.inputs[1].default_value = stretch
            noise = nodes.new("ShaderNodeTexNoise")
            noise.inputs["Scale"].default_value = scale
            noise.inputs["Detail"].default_value = 6.0
            mr = nodes.new("ShaderNodeMapRange")
            mr.clamp = True
            mr.inputs[1].default_value = 0.3
            mr.inputs[2].default_value = 0.7
            mr.inputs[3].default_value = 1.0 - amt
            mr.inputs[4].default_value = 1.0 + amt
            col_scale = nodes.new("ShaderNodeVectorMath")
            col_scale.operation = "SCALE"
            col_scale.inputs[0].default_value = rgb
            bump = nodes.new("ShaderNodeBump")
            bump.inputs["Distance"].default_value = bump_dist
            bump.inputs["Strength"].default_value = 1.0
            # Object coords stay in inches and move rigidly when a hinged/slid part transforms.
            for src, dst in (
                (tex_coord.outputs["Object"], mul.inputs[0]),
                (mul.outputs[0], noise.inputs["Vector"]),
                (noise.outputs["Fac"], mr.inputs[0]),
                (mr.outputs[0], col_scale.inputs["Scale"]),
                (col_scale.outputs[0], bsdf.inputs["Base Color"]),
                (noise.outputs["Fac"], bump.inputs["Height"]),
                (bump.outputs[0], bsdf.inputs["Normal"]),
            ):
                nt.links.new(src, dst)

        self._cache[key] = m
        return m


def _make_mesh(sc, vs, fs, mat, bev: float = 0.0, smooth: bool = False):
    me = bpy.data.meshes.new("m")
    me.from_pydata(vs, [], fs)
    me.validate()
    bm = bmesh.new()
    bm.from_mesh(me)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(me)
    bm.free()
    if smooth:
        for poly in me.polygons:
            poly.use_smooth = True
    obj = bpy.data.objects.new("m", me)
    sc.collection.objects.link(obj)
    me.materials.append(mat)
    if bev and bev > 0.0:
        mod = obj.modifiers.new("b", "BEVEL")
        mod.width = float(bev)
        mod.segments = 2
        mod.limit_method = "ANGLE"
    return obj


def _make_prism(sc, pts, a: float, b: float, ax: str, mat, bev: float = 0.0):
    if ax == "y":
        proj = lambda q, t: V(q[0], t, q[1])
    elif ax == "x":
        proj = lambda q, t: V(t, q[0], q[1])
    elif ax == "z":
        proj = lambda q, t: V(q[0], q[1], t)
    else:
        raise ValueError(f"Unknown prism axis: {ax!r}")
    n = len(pts)
    if n < 3:
        raise ValueError(f"Prism requires at least 3 points, got {n}")
    vs = [proj(q, a) for q in pts] + [proj(q, b) for q in pts]
    fs = [tuple(range(n)), tuple(range(n, 2 * n))] + [
        (i, (i + 1) % n, n + (i + 1) % n, n + i) for i in range(n)
    ]
    return _make_mesh(sc, vs, fs, mat, bev=bev)


def _make_cyl(sc, a, b, r: float, mat):
    va, vb = V(*a), V(*b)
    d = vb - va
    if d.length <= 1e-7:
        raise ValueError(f"Zero-length cylinder: {a} -> {b}")
    if r <= 0:
        raise ValueError(f"Cylinder radius must be positive, got {r}")
    bm = bmesh.new()
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=32,
        radius1=float(r),
        radius2=float(r),
        depth=d.length,
    )
    me = bpy.data.meshes.new("c")
    bm.to_mesh(me)
    bm.free()
    for poly in me.polygons:
        poly.use_smooth = len(poly.vertices) < 5
    obj = bpy.data.objects.new("c", me)
    sc.collection.objects.link(obj)
    me.materials.append(mat)
    # Assign matrix_world directly so later `at`/`open` transforms do not wait on a view_layer update.
    obj.matrix_world = Matrix.Translation((va + vb) * 0.5) @ d.to_track_quat("Z", "Y").to_matrix().to_4x4()
    return obj


def _make_tube(sc, pts, r: float, mat):
    if len(pts) < 2:
        raise ValueError(f"Tube requires at least 2 points, got {len(pts)}")
    if r <= 0:
        raise ValueError(f"Tube radius must be positive, got {r}")
    curve = bpy.data.curves.new("t", "CURVE")
    curve.dimensions = "3D"
    curve.bevel_depth = float(r)
    curve.bevel_resolution = 6
    curve.resolution_u = 24
    curve.use_fill_caps = True
    spline = curve.splines.new("BEZIER")
    spline.use_smooth = True
    spline.bezier_points.add(len(pts) - 1)
    for bp, q in zip(spline.bezier_points, pts):
        bp.co = V(*q)
        bp.handle_left_type = "AUTO"
        bp.handle_right_type = "AUTO"
    obj = bpy.data.objects.new("t", curve)
    sc.collection.objects.link(obj)
    curve.materials.append(mat)
    return obj


def build_prim(sc, prim: dict, mats: MaterialCache):
    if not isinstance(prim, dict):
        raise ValueError(f"Prim must be an object, got {type(prim).__name__}")
    t = prim.get("t")
    if "m" not in prim:
        raise ValueError(f"Prim missing material 'm': {prim!r}")
    mat = mats.get(prim["m"])

    if t == "box":
        a, b = prim["a"], prim["b"]
        x0, x1 = min(a[0], b[0]), max(a[0], b[0])
        y0, y1 = min(a[1], b[1]), max(a[1], b[1])
        z0, z1 = min(a[2], b[2]), max(a[2], b[2])
        return _make_prism(
            sc, [(x0, z0), (x1, z0), (x1, z1), (x0, z1)], y0, y1, "y", mat, bev=float(prim.get("bev", 0.0))
        )
    if t == "prism":
        return _make_prism(
            sc,
            prim["p"],
            float(prim["from"]),
            float(prim["to"]),
            prim["ax"],
            mat,
            bev=float(prim.get("bev", 0.0)),
        )
    if t == "mesh":
        vs = [V(*v) for v in prim["v"]]
        return _make_mesh(
            sc, vs, prim["f"], mat, bev=float(prim.get("bev", 0.0)), smooth=bool(prim.get("smooth", False))
        )
    if t == "cyl":
        return _make_cyl(sc, prim["a"], prim["b"], float(prim["r"]), mat)
    if t == "tube":
        return _make_tube(sc, prim["p"], float(prim["r"]), mat)
    raise ValueError(f"Unknown prim type: {t!r}")


def _add_scene_light(sc, light_spec: dict) -> None:
    ltype = light_spec.get("type")
    if ltype not in ("strip", "lamp", "window"):
        raise ValueError(f"Unknown light type: {ltype!r}")
    pos = light_spec.get("p", [0, 0, 0])
    dir_raw = light_spec.get("dir", [-1, 0, -0.14] if ltype == "window" else [0, 0, -1])
    warm = bool(light_spec.get("warm", ltype != "window"))
    color = (1.0, 0.80, 0.58) if warm else (0.90, 0.95, 1.0)

    dv = V(*dir_raw)
    dv = Vector((0, 0, -1)) if dv.length < 1e-6 else dv.normalized()
    rot_mat = dv.to_track_quat("-Z", "Y").to_matrix()

    raw_size = light_spec.get("size", [12, 12])
    if isinstance(raw_size, (int, float)):
        sx = sy = max(float(raw_size), 0.2)
    elif len(raw_size) == 2:
        sx = max(float(raw_size[0]), 0.2)
        sy = max(float(raw_size[1]), 0.2)
    elif len(raw_size) >= 3:
        rx = rot_mat @ Vector((1.0, 0.0, 0.0))
        ry = rot_mat @ Vector((0.0, 1.0, 0.0))
        s3 = [abs(float(raw_size[0])), abs(float(raw_size[1])), abs(float(raw_size[2]))]
        sx = max(abs(rx.x) * s3[0] + abs(rx.y) * s3[1] + abs(rx.z) * s3[2], 0.2)
        sy = max(abs(ry.x) * s3[0] + abs(ry.y) * s3[1] + abs(ry.z) * s3[2], 0.2)
    else:
        sx = sy = 12.0

    if ltype == "strip":
        ld = bpy.data.lights.new("strip", "AREA")
        ld.shape = "RECTANGLE"
        ld.size = sx
        ld.size_y = sy
        ld.energy = max(600.0, max(sx, sy) * 50.0)
    elif ltype == "window":
        ld = bpy.data.lights.new("window", "AREA")
        ld.shape = "RECTANGLE"
        ld.size = sx
        ld.size_y = sy
        ld.energy = max(15000.0, sx * sy * 32.0)
    else:
        ld = bpy.data.lights.new("lamp", "SPOT")
        ld.spot_size = math.radians(105.0)
        ld.spot_blend = 0.6
        ld.shadow_soft_size = max(1.0, min(sx, sy) * 0.25)
        ld.energy = 18000.0

    ld.color = color
    obj = bpy.data.objects.new(ld.name, ld)
    obj.location = V(*pos)
    obj.rotation_euler = rot_mat.to_euler()
    obj.visible_camera = False
    sc.collection.objects.link(obj)


def _add_soft_daylight(sc, cam_from: tuple[float, float, float], cam_to: tuple[float, float, float]) -> None:
    world = bpy.data.worlds.new("w")
    sc.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes["Background"]
    bg.inputs[0].default_value = (0.85, 0.92, 1.0, 1.0)
    bg.inputs[1].default_value = 1.3

    eye = V(*cam_from)
    target = V(*cam_to)
    fwd = target - eye
    dist = max(fwd.length, 24.0)
    fwd = Vector((0, 1, 0)) if fwd.length < 1e-6 else fwd.normalized()

    # Soft bounce fill behind the camera view; hidden from glossy/transmission so it never adds fake highlights.
    fill = bpy.data.lights.new("daylight_fill", "AREA")
    fill.shape = "RECTANGLE"
    fill.size = 110.0
    fill.size_y = 60.0
    fill.energy = 1.45 * dist * dist
    fill.color = (0.98, 0.97, 0.95)
    fobj = bpy.data.objects.new("daylight_fill", fill)
    fobj.location = eye + fwd * 2.0
    fobj.rotation_euler = fwd.to_track_quat("-Z", "Y").to_euler()
    fobj.visible_camera = False
    fobj.visible_glossy = False
    fobj.visible_transmission = False
    sc.collection.objects.link(fobj)


def build_scene(
    scene_data: dict,
    *,
    materials_path: Path | None = None,
    open_ids: set[str] | None = None,
    cam_from: tuple[float, float, float] = (72.0, 180.0, 56.0),
    cam_to: tuple[float, float, float] = (72.0, 0.0, 42.0),
    fov: float = 55.0,
    size: tuple[int, int] = (2000, 1320),
    samples: int = 256,
) -> dict:
    if not isinstance(scene_data, dict):
        raise ValueError("Scene JSON must be an object")
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    mats = MaterialCache(load_materials(materials_path))
    open_set = set(open_ids or ())

    thing_objs: dict[str, list] = {}
    prim_count = 0
    for thing in scene_data.get("things", []):
        tid = thing.get("id", "")
        objs = [build_prim(sc, prim, mats) for prim in thing.get("prims", [])]
        prim_count += len(objs)

        at = thing.get("at")
        if at:
            pos = at.get("pos", [0, 0, 0])
            rot = float(at.get("rot", 0.0))
            m_at = Matrix.Translation(V(*pos)) @ Matrix.Rotation(-math.radians(rot), 4, "Z")
            for obj in objs:
                obj.matrix_world = m_at @ obj.matrix_world

        if tid in open_set and thing.get("open"):
            op = thing["open"]
            otype = op.get("type")
            if otype == "hinge":
                ax, ay = op["axis"]
                deg = float(op["deg"])
                pivot = V(ax, ay, 0.0)
                m_open = (
                    Matrix.Translation(pivot)
                    @ Matrix.Rotation(-math.radians(deg), 4, "Z")
                    @ Matrix.Translation(-pivot)
                )
            elif otype == "slide":
                dx, dy, dz = op["by"]
                m_open = Matrix.Translation(V(dx, dy, dz))
            else:
                raise ValueError(f"Unknown open type: {otype!r}")
            for obj in objs:
                obj.matrix_world = m_open @ obj.matrix_world

        if tid:
            thing_objs.setdefault(tid, []).extend(objs)

    for light in scene_data.get("lights", []):
        _add_scene_light(sc, light)
    _add_soft_daylight(sc, cam_from, cam_to)

    cam_data = bpy.data.cameras.new("cam")
    cam_obj = bpy.data.objects.new("cam", cam_data)
    sc.collection.objects.link(cam_obj)
    sc.camera = cam_obj
    eye = V(*cam_from)
    target = V(*cam_to)
    cam_obj.location = eye
    cam_obj.rotation_euler = (target - eye).to_track_quat("-Z", "Y").to_euler()
    cam_data.clip_start = 1.0
    cam_data.clip_end = 2000.0
    cam_data.sensor_fit = "HORIZONTAL"
    cam_data.sensor_width = 36.0
    cam_data.lens = 18.0 / math.tan(math.radians(fov) / 2.0)

    r = sc.render
    r.resolution_x = int(size[0])
    r.resolution_y = int(size[1])
    r.resolution_percentage = 100
    r.engine = "CYCLES"
    sc.cycles.samples = int(samples)
    sc.cycles.use_denoising = True
    sc.cycles.max_bounces = 8

    sc.view_settings.view_transform = "AgX"
    sc.view_settings.look = "AgX - Medium High Contrast"
    sc.view_settings.exposure = 0.95

    return {"scene": sc, "things": thing_objs, "prims": prim_count}


def _parse_vec3(text: str) -> tuple[float, float, float]:
    parts = [float(x) for x in text.split(",")]
    if len(parts) != 3:
        raise argparse.ArgumentTypeError(f"Expected x,y,z, got {text!r}")
    return (parts[0], parts[1], parts[2])


def _parse_size(text: str) -> tuple[int, int]:
    parts = text.lower().split("x")
    if len(parts) != 2:
        raise argparse.ArgumentTypeError(f"Expected WxH, got {text!r}")
    w, h = int(parts[0]), int(parts[1])
    if w <= 0 or h <= 0:
        raise argparse.ArgumentTypeError(f"Size must be positive, got {text!r}")
    return (w, h)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Render a live-room scene list with Cycles.")
    parser.add_argument("scene", help="Path to scene list JSON")
    parser.add_argument("out", help="Output PNG path")
    parser.add_argument("--from", dest="cam_from", type=_parse_vec3, required=True, help="Camera eye x,y,z")
    parser.add_argument("--to", dest="cam_to", type=_parse_vec3, required=True, help="Camera target x,y,z")
    parser.add_argument("--fov", type=float, default=55.0, help="Horizontal FOV in degrees")
    parser.add_argument("--size", type=_parse_size, default=(2000, 1320), help="Output WxH")
    parser.add_argument("--samples", type=int, default=256, help="Cycles samples")
    parser.add_argument("--open", action="append", default=[], help="Comma-separated thing IDs to open")
    parser.add_argument("--time", dest="time_out", default=None, help="Optional timing JSON output path")
    args = parser.parse_args(argv)

    t0 = time.monotonic()
    scene_path = Path(args.scene)
    scene_data = json.loads(scene_path.read_text(encoding="utf-8"))
    open_ids = {tok.strip() for item in args.open for tok in item.split(",") if tok.strip()}

    built = build_scene(
        scene_data,
        open_ids=open_ids,
        cam_from=args.cam_from,
        cam_to=args.cam_to,
        fov=args.fov,
        size=args.size,
        samples=args.samples,
    )
    sc = built["scene"]
    out_path = Path(args.out).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    sc.render.image_settings.file_format = "PNG"
    sc.render.filepath = str(out_path)
    bpy.ops.render.render(write_still=True)

    elapsed = round(time.monotonic() - t0, 2)
    if args.time_out:
        time_path = Path(args.time_out)
        time_path.parent.mkdir(parents=True, exist_ok=True)
        time_path.write_text(
            json.dumps({"seconds": elapsed, "samples": int(args.samples), "prims": built["prims"]}) + "\n",
            encoding="utf-8",
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
