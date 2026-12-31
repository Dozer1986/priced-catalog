"""Render driver run via ``render render.py [args]`` inside a job directory."""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
from pathlib import Path

os.environ["OPENCV_IO_ENABLE_OPENEXR"] = "1"

import bpy
import cv2
import numpy as np
from mathutils import Matrix, Vector

from jobs import DEFAULT_STOP_SIZE, RenderJob, pending_jobs, plan_jobs, write_hash
from scene import build_scene
from schema import selected

SPP = int(os.environ.get("SPP", 64))
PCT = int(os.environ.get("PCT", 100))
PAD = 170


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


def _configure_camera(sc, target_cfg: dict, kind: str) -> tuple[int, int]:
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
    r.use_border = True
    r.use_crop_to_border = True
    r.border_min_x, r.border_max_x = 0.0, 1.0
    r.border_min_y, r.border_max_y = 0.0, 1.0
    r.image_settings.file_format = "OPEN_EXR"
    r.image_settings.color_mode = "RGB"
    r.image_settings.color_depth = "16"
    r.image_settings.exr_codec = "ZIP"
    return int(w), int(h)


def _apply_crop(sc, mask_path: Path, crop_json_path: Path) -> None:
    arr = cv2.imread(str(mask_path), -1)
    if arr is None:
        raise FileNotFoundError(f"Mask EXR missing for crop: {mask_path}")
    rh, rw = arr.shape[:2]
    m = arr[..., 0] > 0.01
    ys, xs = np.where(m)
    if len(xs):
        pad = max(1, round(PAD * rw / max(sc.render.resolution_x, 1)))
        x0 = max(int(xs.min()) - pad, 0)
        x1 = min(int(xs.max()) + 1 + pad, rw)
        y0 = max(int(ys.min()) - pad, 0)
        y1 = min(int(ys.max()) + 1 + pad, rh)
    else:
        x0, y0, x1, y1 = 0, 0, 8, 8
    crop_json_path.write_text(json.dumps([x0, y0, x1, y1, rw, rh]), encoding="utf-8")
    r = sc.render
    r.border_min_x = x0 / rw
    r.border_max_x = x1 / rw
    r.border_max_y = 1.0 - y0 / rh
    r.border_min_y = 1.0 - y1 / rh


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


def _render_job(sc, groups: dict, job: RenderJob, job_dir: Path,
                view_cfg: dict, mask_mat, dist_mat) -> None:
    w, h = _configure_camera(sc, view_cfg, job.view_kind)
    show_set = set(job.show_groups)
    mask_set = set(job.mask_groups)

    for gname, objs in groups.items():
        if gname.startswith("light:"):
            continue
        visible = gname in show_set
        is_mask = gname in mask_set
        for obj in objs:
            if gname == "room_lights" and obj.type == "LIGHT":
                continue
            obj.hide_render = not visible
            obj.pass_index = 1 if is_mask else 0

    _set_lighting(groups, job.lights_ceiling, job.active_light_opts)

    vl = sc.view_layers[0]
    vl.material_override = {"M": mask_mat, "D": dist_mat}.get(job.pass_kind)
    is_aux = job.pass_kind in ("M", "D")
    sc.cycles.samples = 1 if job.pass_kind == "D" else (16 if is_aux else SPP)
    sc.cycles.use_denoising = not is_aux
    sc.cycles.pixel_filter_type = "BOX" if job.pass_kind == "D" else "BLACKMAN_HARRIS"
    sc.cycles.filter_width = 0.01 if job.pass_kind == "D" else 1.5

    out_dir = job_dir / "gen" / job.view_id
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / job.filename
    sc.render.filepath = str(out_path)

    crop_json = out_dir / f"{job.name}.{job.pass_kind}.json"
    if job.crop_from_mask:
        _apply_crop(sc, out_dir / f"{job.crop_from_mask}.M.exr", crop_json)
    elif crop_json.exists():
        crop_json.unlink()

    t0 = time.time()
    bpy.ops.render.render(write_still=True)
    write_hash(job_dir, job)
    print(f"done {job.view_id} {job.filename} ({time.time() - t0:.1f}s)", flush=True)


def render_full_looks(sc, groups: dict, room: dict, design: dict, job_dir: Path,
                      view_filter: set[str] | None, mask_mat, dist_mat) -> None:
    """Render full ground-truth pictures for each look at each view (for check_layers.py)."""
    room_thing_ids = [th["id"] for th in room.get("things", [])]
    by_id = {o["id"]: o for o in design.get("options", [])}
    views = [v for v in design.get("views", []) if view_filter is None or v["id"] in view_filter]

    for li, look in enumerate(design.get("looks", [])):
        active = selected(design, look.get("options", []))
        removed = {tid for oid in active for tid in (by_id[oid].get("remove") or ())}
        show_set = {"shell", "room_lights"} | {f"thing:{tid}" for tid in room_thing_ids if tid not in removed}
        light_opts = []
        for oid in active:
            o = by_id[oid]
            if o.get("finish"):
                show_set.add(f"fin:{oid}")
            if o.get("parts"):
                show_set.add(f"opt:{oid}")
                if groups.get(f"light:{oid}"):
                    light_opts.append(oid)

        ceil_mult = 0.62 if light_opts else 1.0
        for v in views:
            _configure_camera(sc, v, "view")
            for gname, objs in groups.items():
                if gname.startswith("light:"):
                    continue
                for obj in objs:
                    if gname == "room_lights" and obj.type == "LIGHT":
                        continue
                    obj.hide_render = gname not in show_set
                    obj.pass_index = 0
            _set_lighting(groups, ceil_mult, tuple(light_opts))
            sc.view_layers[0].material_override = None
            sc.cycles.samples = SPP
            sc.cycles.use_denoising = True
            sc.cycles.pixel_filter_type = "BLACKMAN_HARRIS"
            sc.cycles.filter_width = 1.5

            out_dir = job_dir / "gen" / v["id"]
            out_dir.mkdir(parents=True, exist_ok=True)
            out_path = out_dir / f"full_{li}.exr"
            sc.render.filepath = str(out_path)
            t0 = time.time()
            bpy.ops.render.render(write_still=True)
            print(f"done {v['id']} full_{li}.exr ({time.time() - t0:.1f}s)", flush=True)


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

    built = build_scene(room, design)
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

    for job in todo:
        _render_job(sc, groups, job, job_dir, targets[job.view_id], mask_mat, dist_mat)

    if args.full_looks:
        render_full_looks(sc, groups, room, design, job_dir, vfilter, mask_mat, dist_mat)


if __name__ == "__main__":
    main()
