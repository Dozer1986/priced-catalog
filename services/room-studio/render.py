"""Render driver run via ``render render.py [args]`` inside a job directory."""
from __future__ import annotations

import argparse
import json
import math
import os
import time
from pathlib import Path

import bpy
from mathutils import Matrix, Vector

from jobs import DEFAULT_STOP_SIZE, DIM, Plan, pending_jobs, plan_jobs, write_hash
from scene import build_scene
from schema import selected

SPP = int(os.environ.get("SPP", 64))
PCT = int(os.environ.get("PCT", 100))


def _flat_material(name: str, node_type: str, output_name: str):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nodes = m.node_tree.nodes
    nodes.clear()
    em = nodes.new("ShaderNodeEmission")
    out = nodes.new("ShaderNodeOutputMaterial")
    src = nodes.new(node_type)
    m.node_tree.links.new(src.outputs[output_name], em.inputs[0])
    m.node_tree.links.new(em.outputs[0], out.inputs[0])
    return m


def _configure_camera(sc, target_cfg: dict, kind: str) -> None:
    cam = sc.camera.data
    cam_obj = sc.camera
    eye = Vector(target_cfg["eye"])
    if kind == "stop":
        w, h = tuple(target_cfg.get("size", DEFAULT_STOP_SIZE))
        cam.type = "PANO"
        cam.panorama_type = "EQUIRECTANGULAR"
        cam_obj.matrix_world = Matrix.Translation(eye) @ Matrix.Rotation(math.pi / 2.0, 4, "X")
    else:
        w, h = tuple(target_cfg["size"])
        cam.type = "PERSP"
        look_at = Vector(target_cfg["look_at"])
        fwd = (look_at - eye).normalized()
        right = fwd.cross(Vector((0.0, 0.0, 1.0))).normalized()
        up = right.cross(fwd).normalized()
        cam_obj.matrix_world = Matrix((
            (right.x, up.x, -fwd.x, eye.x),
            (right.y, up.y, -fwd.y, eye.y),
            (right.z, up.z, -fwd.z, eye.z),
            (0.0, 0.0, 0.0, 1.0),
        ))
        cam.sensor_fit = "HORIZONTAL"
        cam.sensor_width = 36.0
        fov_rad = math.radians(float(target_cfg["fov"]))
        cam.lens = 18.0 / math.tan(fov_rad / 2.0)
        cam.shift_x = 0.0
        cam.shift_y = 0.0

    r = sc.render
    r.resolution_x = int(w)
    r.resolution_y = int(h)
    r.resolution_percentage = PCT
    r.image_settings.file_format = "OPEN_EXR"
    r.image_settings.color_mode = "RGB"
    r.image_settings.color_depth = "16"
    r.image_settings.exr_codec = "ZIP"


def _set_lighting(groups: dict, ceiling_mult: float, active_lights: tuple[str, ...]) -> None:
    dome_mat = bpy.data.materials.get("rs_lampdome")
    if dome_mat is not None:
        dome_mat.node_tree.nodes["Principled BSDF"].inputs["Emission Strength"].default_value = (
            6.0 * ceiling_mult
        )
    blue_mat = bpy.data.materials.get("rs_blue")
    if blue_mat is not None:
        blue_mat.node_tree.nodes["Principled BSDF"].inputs["Emission Strength"].default_value = (
            0.9 if ceiling_mult > 0 else 0.0
        )
    win_mat = bpy.data.materials.get("rs_win_glass")
    if win_mat is not None:
        win_mat.node_tree.nodes["Principled BSDF"].inputs["Emission Strength"].default_value = (
            3.2 * ceiling_mult
        )

    for obj in groups.get("room_lights", []):
        if obj.type == "LIGHT":
            if "_rs_base_energy" not in obj:
                obj["_rs_base_energy"] = float(obj.data.energy)
            obj.hide_render = ceiling_mult <= 0.0
            obj.data.energy = float(obj["_rs_base_energy"]) * ceiling_mult

    for gname, objs in groups.items():
        if not gname.startswith("light:"):
            continue
        oid = gname.split(":", 1)[1]
        is_on = oid in active_lights
        for obj in objs:
            obj.hide_render = not is_on


def _render(sc, groups: dict, view_cfg: dict, view_kind: str, show: tuple[str, ...], mask: tuple[str, ...],
            ceiling: float, lights: tuple[str, ...], pass_kind: str, override, out_path: Path,
            hair_mats: dict | None = None, walk_body=None) -> None:
    _configure_camera(sc, view_cfg, view_kind)
    for gname, objs in groups.items():
        if gname.startswith("light:"):
            continue
        for obj in objs:
            if gname == "room_lights" and obj.type == "LIGHT":
                continue
            obj.hide_render = gname not in show
            obj.pass_index = int(gname in mask)
    _set_lighting(groups, ceiling, lights)

    swaps = []
    if hair_mats and pass_kind == "M":
        for gname in show:
            for obj in groups.get(gname, []):
                if obj.type in ("MESH", "CURVE", "FONT") and not obj.hide_render:
                    for slot in obj.material_slots:
                        swaps.append((slot, slot.material))
                        if obj is walk_body and slot.material in hair_mats:
                            slot.material = hair_mats[slot.material]
                        else:
                            slot.material = override
        sc.view_layers[0].material_override = None
    else:
        sc.view_layers[0].material_override = override

    is_aux = pass_kind in ("M", "D")
    sc.cycles.samples = 1 if pass_kind == "D" else (16 if is_aux else SPP)
    sc.cycles.use_denoising = not is_aux
    sc.cycles.pixel_filter_type = "BOX" if pass_kind == "D" else "BLACKMAN_HARRIS"
    sc.cycles.filter_width = 0.01 if pass_kind == "D" else 1.5

    out_path.parent.mkdir(parents=True, exist_ok=True)
    sc.render.filepath = str(out_path)
    t0 = time.time()
    try:
        bpy.ops.render.render(write_still=True)
    finally:
        for slot, orig_mat in swaps:
            slot.material = orig_mat
    print(f"done {view_cfg['id']} {out_path.name} ({time.time() - t0:.1f}s)", flush=True)


def render_full_looks(sc, groups: dict, plan: Plan, job_dir: Path, view_filter: set[str] | None) -> None:
    """Render full ground-truth pictures for each look at each view (for check_layers.py)."""
    keeps = [o["id"] for o in plan.options if o["id"].startswith("keep_")]
    for li, look in enumerate(plan.design.get("looks", [])):
        active = selected(plan.design, look["options"] + keeps)
        lights = plan.lights_in(active)
        for v in plan.design["views"]:
            if view_filter is None or v["id"] in view_filter:
                _render(sc, groups, v, "view", plan.groups(active), (), DIM if lights else 1.0, lights, "L", None,
                        job_dir / "gen" / v["id"] / f"full_{li}.exr")


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Render Room Studio jobs.")
    parser.add_argument("views", nargs="*", help="Optional view/stop ids to render")
    parser.add_argument("--force", action="store_true", help="Ignore content hash cache")
    parser.add_argument("--full-looks", action="store_true", help="Also render full reference images for looks")
    args = parser.parse_args(argv)

    job_dir = Path.cwd()
    room = json.loads((job_dir / "room.json").read_text(encoding="utf-8"))
    design = json.loads((job_dir / "design.json").read_text(encoding="utf-8"))
    vfilter = set(args.views) if args.views else None

    jobs = plan_jobs(room, design, job_dir, spp=SPP, pct=PCT, view_filter=vfilter)
    todo = jobs if args.force else pending_jobs(job_dir, jobs)
    print(f"Planned {len(jobs)} jobs, {len(todo)} to render (SPP={SPP}, PCT={PCT})", flush=True)

    if not todo and not args.full_looks:
        return

    plan = Plan(room, design)
    built = build_scene(plan.room, plan.design)
    sc = built["scene"]
    groups = built["groups"]
    cam_data = bpy.data.cameras.new("rs_cam")
    cam_obj = bpy.data.objects.new("rs_cam", cam_data)
    sc.collection.objects.link(cam_obj)
    sc.camera = cam_obj
    cam_data.clip_start = 0.5
    cam_data.clip_end = 1500.0

    mask_mat = _flat_material("rs_mask", "ShaderNodeObjectInfo", "Object Index")
    dist_mat = _flat_material("rs_dist", "ShaderNodeCameraData", "View Distance")
    targets = {v["id"]: v for v in design.get("views", [])} | {s["id"]: s for s in design.get("stops", [])}

    for job in [j for j in todo if j.walk_frame is None]:
        _render(sc, groups, targets[job.view_id], job.view_kind, job.show_groups, job.mask_groups, job.lights_ceiling,
                job.active_light_opts, job.pass_kind, {"M": mask_mat, "D": dist_mat}.get(job.pass_kind),
                job_dir / "gen" / job.view_id / job.filename)
        write_hash(job_dir, job)

    if args.full_looks:
        render_full_looks(sc, groups, plan, job_dir, vfilter)

    walk_todo = [j for j in todo if j.walk_frame is not None]
    if walk_todo:
        try:
            from walk import WalkRig, hairmatte, resolve_avatar_dir

            avatar_dir = resolve_avatar_dir(job_dir)
            rig = WalkRig(sc, avatar_dir)
            groups["walk"] = rig.objects
            hair_mats = {
                m: hairmatte(m) for m in rig.body.data.materials if m is not None and "opacity" in m.name
            }
            walk_points = design["walk"]["points"]
            posed_frame: int | None = None
            for job in walk_todo:
                if posed_frame != job.walk_frame:
                    rig.pose(job.walk_frame, walk_points, sc)
                    posed_frame = job.walk_frame
                _render(
                    sc, groups, targets[job.view_id], job.view_kind, job.show_groups, job.mask_groups,
                    job.lights_ceiling, job.active_light_opts, job.pass_kind,
                    {"M": mask_mat, "D": dist_mat}.get(job.pass_kind),
                    job_dir / "gen" / job.view_id / job.filename,
                    hair_mats=hair_mats if job.pass_kind == "M" else None,
                    walk_body=rig.body,
                )
                write_hash(job_dir, job)
        except Exception as exc:
            print(f"walk render skipped: {exc}", flush=True)


if __name__ == "__main__":
    main()
