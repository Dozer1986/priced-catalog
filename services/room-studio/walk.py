"""Rocketbox walking character for Room Studio walk animations (MIT avatar assets)."""
from __future__ import annotations

import math
import os
from pathlib import Path
from typing import Any, Sequence

from schema import WALK_FPS, WALK_FRAMES, WALK_HEIGHT_IN, walk_point

TALL = WALK_HEIGHT_IN  # 65 inches
N = WALK_FRAMES        # 27 frames (0..26)
FPS = WALK_FPS         # 15 frames per second

DEFAULT_AVATAR_DIR = Path("/root/work/room-studio-avatar")
REQUIRED_AVATAR_FILES = (
    "f14.fbx",
    "f_walk_neutral.fbx",
    "f_walk_stop.fbx",
    "f017_body_color.tga",
    "f017_body_normal.tga",
    "f017_head_color.tga",
    "f017_head_normal.tga",
    "f017_opacity_color.tga",
)


def resolve_avatar_dir(job_dir: Path | None = None) -> Path:
    """Locate the Rocketbox avatar folder (job's ``avatar/`` first, then ``ROOM_STUDIO_AVATAR``)."""
    candidates: list[Path] = []
    if job_dir is not None:
        candidates.append(job_dir / "avatar")
    candidates.append(Path.cwd() / "avatar")
    env_path = os.environ.get("ROOM_STUDIO_AVATAR")
    if env_path:
        candidates.append(Path(env_path))
    candidates.append(DEFAULT_AVATAR_DIR)

    for cand in candidates:
        if cand.is_dir() and all((cand / fname).is_file() for fname in REQUIRED_AVATAR_FILES):
            return cand
    missing_hint = candidates[0] / REQUIRED_AVATAR_FILES[0]
    raise FileNotFoundError(
        f"Missing avatar files in {candidates[0]} or ROOM_STUDIO_AVATAR ({DEFAULT_AVATAR_DIR}); e.g. {missing_hint}"
    )


def dress(body: Any, avatar_dir: Path) -> None:
    """Configure Rocketbox skin, head, and hair-card materials on ``body``."""
    import bpy

    me = body.data
    k = next(i for i, m in enumerate(me.materials) if "opacity" in m.name)
    me.materials.append(me.materials[k].copy())
    me.materials[-1].name = "opacity crown"
    # Hair cards on the crown and at the back get a material of their own; she looks along -y
    centers = {f.index: body.matrix_world @ f.center for f in me.polygons if f.material_index == k}
    top = max(c.z for c in centers.values())
    mid = sum(c.y for c in centers.values()) / len(centers)
    for idx, c in centers.items():
        if c.z > top - 4.5 / 68.7 * 1.745 or c.y > mid + 0.05:
            me.polygons[idx].material_index = len(me.materials) - 1

    for m in body.data.materials:
        kind = "opacity" if "opacity" in m.name else "head" if "head" in m.name else "body"
        m.use_nodes = True
        tree = m.node_tree
        tree.nodes.clear()
        new_node = tree.nodes.new
        out = new_node("ShaderNodeOutputMaterial")
        p = new_node("ShaderNodeBsdfPrincipled")
        tree.links.new(p.outputs[0], out.inputs[0])

        def tex(name: str, data: bool = False):
            t = new_node("ShaderNodeTexImage")
            t.image = bpy.data.images.load(str(avatar_dir / f"f017_{name}.tga"), check_existing=True)
            t.image.colorspace_settings.name = "Non-Color" if data else "sRGB"
            return t

        c = tex(f"{kind}_color")
        tree.links.new(c.outputs[0], p.inputs["Base Color"])
        p.inputs["Roughness"].default_value = 0.8 if kind == "body" else 0.62
        p.inputs["Specular IOR Level"].default_value = 0.3

        if kind == "opacity":
            # Thin hair cards: throw no shadow, hide crown backfaces, lift darkest strands slightly
            h = new_node("ShaderNodeMath")
            h.operation = "MULTIPLY"
            inv = new_node("ShaderNodeMath")
            inv.operation = "SUBTRACT"
            inv.inputs[0].default_value = 1.0
            mx = new_node("ShaderNodeMath")
            mx.operation = "MAXIMUM"
            tree.links.new(new_node("ShaderNodeLightPath").outputs["Is Shadow Ray"], mx.inputs[0])
            mx.inputs[1].default_value = 0.0
            if "crown" in m.name:
                tree.links.new(new_node("ShaderNodeNewGeometry").outputs["Backfacing"], mx.inputs[1])
            tree.links.new(mx.outputs[0], inv.inputs[1])
            tree.links.new(c.outputs[1], h.inputs[0])
            tree.links.new(inv.outputs[0], h.inputs[1])
            tree.links.new(h.outputs[0], p.inputs["Alpha"])
            lift = new_node("ShaderNodeVectorMath")
            lift.operation = "MAXIMUM"
            lift.inputs[1].default_value = (0.04, 0.025, 0.016)
            tree.links.new(c.outputs[0], lift.inputs[0])
            tree.links.new(lift.outputs[0], p.inputs["Base Color"])
            continue

        n = new_node("ShaderNodeNormalMap")
        n.inputs[0].default_value = 0.8
        tree.links.new(tex(f"{kind}_normal", True).outputs[0], n.inputs["Color"])
        tree.links.new(n.outputs[0], p.inputs["Normal"])
        if kind == "head":
            p.inputs["Subsurface Weight"].default_value = 0.08
            p.inputs["Subsurface Radius"].default_value = (0.4, 0.15, 0.08)


def hairmatte(mat: Any) -> Any:
    """Create a mask material preserving alpha transparency for hair cards."""
    m = mat.copy()
    p = next(n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    base = p.inputs["Base Color"]
    for link in list(base.links):
        m.node_tree.links.remove(link)
    base.default_value = (0.0, 0.0, 0.0, 1.0)
    p.inputs["Specular IOR Level"].default_value = 0.0
    p.inputs["Emission Color"].default_value = (1.0, 1.0, 1.0, 1.0)
    p.inputs["Emission Strength"].default_value = 1.0
    return m


class WalkRig:
    """Imported Rocketbox figure and walk clips, posed on demand for frame 0..26."""

    def __init__(self, sc: Any, avatar_dir: Path):
        import bpy

        b0 = set(bpy.data.objects)
        bpy.ops.import_scene.fbx(filepath=str(avatar_dir / "f14.fbx"))
        new = set(bpy.data.objects) - b0
        self.arm = next(o for o in new if o.type == "ARMATURE")
        self.body = next(o for o in new if o.type == "MESH")
        self.rest_mw = self.arm.matrix_world.copy()
        dress(self.body, avatar_dir)
        self.objects = [self.arm, self.body]

        self.clip: dict[str, Any] = {}
        for name in ("f_walk_neutral", "f_walk_stop"):
            o0 = set(bpy.data.objects)
            bpy.ops.import_scene.fbx(filepath=str(avatar_dir / f"{name}.fbx"))
            c = next(o for o in set(bpy.data.objects) - o0 if o.type == "ARMATURE")
            c.hide_render = True
            self.clip[name] = c

        self.E = 37 + 36
        self._hips = [self._read_hip(f, sc) for f in range(self.E + 1)]
        far = [-h.y for h in self._hips]
        join = far[36] + (far[36] - far[35])
        self.far = [x + (join if f >= 37 else 0.0) for f, x in enumerate(far)]
        self.scale_k = TALL / 68.7 * 39.37

    def _clip_at(self, f: int) -> tuple[Any, int]:
        return (self.clip["f_walk_neutral"], 1 + f) if f < 37 else (self.clip["f_walk_stop"], f - 36)

    def _read_hip(self, f: int, sc: Any):
        import bpy

        o, g = self._clip_at(f)
        sc.frame_set(g)
        bpy.context.view_layer.update()
        return (o.matrix_world @ o.pose.bones["Bip01 Pelvis"].head).copy()

    def pose(self, i: int, points: Sequence[Sequence[float]], sc: Any) -> None:
        """Pose the character for walk frame ``i`` (0..26) along right-handed floor ``points``."""
        import bpy
        from mathutils import Matrix, Vector

        way = lambda t: Vector(walk_point(points, min(max(t, 0.0), 1.0)))
        L = sum((way((j + 1) / 400.0) - way(j / 400.0)).length for j in range(400))
        f = self.E - 2 * (N - 1) + 2 * i
        s = max(L - (self.far[self.E] - self.far[f]) * self.scale_k, 0.0)
        t = run = 0.0
        while run < s and t < 1.0:
            nxt = min(t + 0.0025, 1.0)
            run += (way(nxt) - way(t)).length
            t = nxt
        t = min(t, 1.0)
        q = way(t)
        t0 = min(t, 0.99)
        d = way(t0 + 0.01) - way(t0)
        if d.length < 1e-6:
            d = way(1.0) - way(0.0)
        head = math.atan2(d.y, d.x)

        src, g = self._clip_at(f)
        sc.frame_set(g)
        bpy.context.view_layer.update()
        h = self._hips[f]

        self.arm.animation_data_clear()
        self.arm.matrix_world = self.rest_mw
        for pb in self.arm.pose.bones:
            pb.matrix_basis = Matrix.Identity(4)
        bpy.context.view_layer.update()

        for pb in self.arm.pose.bones:
            c = pb.constraints.new("COPY_ROTATION")
            c.target = src
            c.subtarget = pb.name
            if pb.name == "Bip01 Pelvis":
                c = pb.constraints.new("COPY_LOCATION")
                c.target = src
                c.subtarget = pb.name
        bpy.context.view_layer.update()

        mats = {pb.name: pb.matrix.copy() for pb in self.arm.pose.bones}
        for pb in self.arm.pose.bones:
            for c in list(pb.constraints):
                pb.constraints.remove(c)
            pb.matrix = mats[pb.name]
            bpy.context.view_layer.update()

        self.arm.matrix_world = (
            Matrix.Translation((q.x, q.y, 0.0))
            @ Matrix.Rotation(head + math.pi / 2.0, 4, "Z")
            @ Matrix.Scale(self.scale_k, 4)
            @ Matrix.Translation((-h.x, -h.y, 0.0))
            @ self.rest_mw
        )
        bpy.context.view_layer.update()
