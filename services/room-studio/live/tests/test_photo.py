"""Tests for live/photo.py geometry, materials, transforms, and errors."""
from __future__ import annotations

import json
import math
import sys
import unittest
from pathlib import Path

import bpy
from mathutils import Vector

LIVE_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(LIVE_DIR))

import photo  # noqa: E402


def world_bbox(objs):
    dg = bpy.context.evaluated_depsgraph_get()
    pts = []
    for obj in objs:
        ev = obj.evaluated_get(dg)
        me = bpy.data.meshes.new_from_object(ev)
        try:
            pts.extend(ev.matrix_world @ v.co for v in me.vertices)
        finally:
            bpy.data.meshes.remove(me)
    lo = [min(p[i] for p in pts) for i in range(3)]
    hi = [max(p[i] for p in pts) for i in range(3)]
    # Convert Blender (X, Y, Z) back to room (x, y, z) = (X, -Y, Z).
    return (lo[0], -hi[1], lo[2]), (hi[0], -lo[1], hi[2])


class PhotoTests(unittest.TestCase):
    def _assert_box_close(self, objs, expected_min, expected_max, places=2):
        got_min, got_max = world_bbox(objs)
        for i in range(3):
            self.assertAlmostEqual(got_min[i], expected_min[i], places=places)
            self.assertAlmostEqual(got_max[i], expected_max[i], places=places)

    def test_each_prim_bounding_box(self):
        scene = {
            "things": [
                {
                    "id": "p_box",
                    "prims": [{"t": "box", "a": [10, 4, 2], "b": [20, 12, 8], "m": "paint", "bev": 0.05}],
                },
                {
                    "id": "p_prism_y",
                    "prims": [
                        {
                            "t": "prism",
                            "ax": "y",
                            "p": [[0, 0], [10, 0], [10, 2], [2, 2], [2, 6], [0, 6]],
                            "from": 3,
                            "to": 9,
                            "m": "wall",
                        }
                    ],
                },
                {
                    "id": "p_prism_x",
                    "prims": [{"t": "prism", "ax": "x", "p": [[1, 2], [5, 2], [5, 7], [1, 7]], "from": 4, "to": 14, "m": "oak"}],
                },
                {
                    "id": "p_prism_z",
                    "prims": [{"t": "prism", "ax": "z", "p": [[2, 3], [8, 3], [8, 9], [2, 9]], "from": 1, "to": 5, "m": "trim"}],
                },
                {
                    "id": "p_mesh",
                    "prims": [
                        {
                            "t": "mesh",
                            "v": [[0, 0, 0], [6, 0, 0], [6, 4, 0], [0, 4, 0], [3, 2, 5]],
                            "f": [[0, 1, 2, 3], [0, 1, 4], [1, 2, 4], [2, 3, 4], [3, 0, 4]],
                            "m": "paint:#8a9a86",
                        }
                    ],
                },
                {
                    "id": "p_cyl",
                    "prims": [{"t": "cyl", "a": [10, 5, 2], "b": [22, 5, 2], "r": 1.5, "m": "steel"}],
                },
                {
                    "id": "p_tube",
                    "prims": [{"t": "tube", "p": [[1, 2, 3], [11, 2, 3]], "r": 2.0, "m": "duct"}],
                },
            ],
            "lights": [],
        }
        built = photo.build_scene(scene)
        t = built["things"]
        self._assert_box_close(t["p_box"], (10, 4, 2), (20, 12, 8))
        self._assert_box_close(t["p_prism_y"], (0, 3, 0), (10, 9, 6))
        self._assert_box_close(t["p_prism_x"], (4, 1, 2), (14, 5, 7))
        self._assert_box_close(t["p_prism_z"], (2, 3, 1), (8, 9, 5))
        self._assert_box_close(t["p_mesh"], (0, 0, 0), (6, 4, 5))
        self._assert_box_close(t["p_cyl"], (10, 3.5, 0.5), (22, 6.5, 3.5))
        self._assert_box_close(t["p_tube"], (1, 0, 1), (11, 4, 5))
        self.assertEqual(built["prims"], 7)

    def test_recolor_and_grain_materials(self):
        scene = {
            "things": [
                {"id": "a", "prims": [{"t": "box", "a": [0, 0, 0], "b": [2, 2, 2], "m": "paint:#8a9a86"}]},
                {"id": "b", "prims": [{"t": "box", "a": [3, 0, 0], "b": [5, 2, 2], "m": "oak"}]},
                {"id": "c", "prims": [{"t": "box", "a": [6, 0, 0], "b": [8, 2, 2], "m": "carpet"}]},
                {"id": "d", "prims": [{"t": "box", "a": [9, 0, 0], "b": [11, 2, 2], "m": "cloth"}]},
            ],
            "lights": [],
        }
        built = photo.build_scene(scene)
        mat_a = built["things"]["a"][0].data.materials[0]
        r, g, b, _ = mat_a.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value
        exp = photo.hex_to_linear("#8a9a86")
        self.assertAlmostEqual(r, exp[0], places=4)
        self.assertAlmostEqual(g, exp[1], places=4)
        self.assertAlmostEqual(b, exp[2], places=4)
        for key in ("b", "c", "d"):
            nt = built["things"][key][0].data.materials[0].node_tree
            self.assertTrue(any(n.type == "BUMP" for n in nt.nodes))

    def test_hinge_and_slide_directions(self):
        scene = {
            "things": [
                {
                    "id": "left_door",
                    "open": {"type": "hinge", "axis": [10, 22], "deg": 90},
                    "prims": [{"t": "box", "a": [10, 22, 4], "b": [26, 22.75, 28], "m": "paint"}],
                },
                {
                    "id": "right_door",
                    "open": {"type": "hinge", "axis": [42, 22], "deg": -90},
                    "prims": [{"t": "box", "a": [26, 22, 4], "b": [42, 22.75, 28], "m": "paint"}],
                },
                {
                    "id": "drawer",
                    "open": {"type": "slide", "by": [0, 12, 0]},
                    "prims": [{"t": "box", "a": [10, 22, 24], "b": [26, 22.75, 29], "m": "paint"}],
                },
            ],
            "lights": [],
        }
        built = photo.build_scene(scene, open_ids={"left_door", "right_door", "drawer"})
        # Left door hinged at x=10, deg=90 swings its free edge (x=26) into the room (+y: 22 -> 38).
        self._assert_box_close(built["things"]["left_door"], (9.25, 22.0, 4.0), (10.0, 38.0, 28.0))
        # Right door hinged at x=42, deg=-90 swings its free edge (x=26) into the room (+y: 22 -> 38).
        self._assert_box_close(built["things"]["right_door"], (42.0, 22.0, 4.0), (42.75, 38.0, 28.0))
        # Drawer slides out into the room (+y: 22..22.75 -> 34..34.75).
        self._assert_box_close(built["things"]["drawer"], (10.0, 34.0, 24.0), (26.0, 34.75, 29.0))

    def test_movable_at_transform(self):
        scene = {
            "things": [
                {
                    "id": "item",
                    "movable": True,
                    "at": {"pos": [20, 10, 30], "rot": 90},
                    "prims": [{"t": "box", "a": [-2, -1, 0], "b": [2, 1, 4], "m": "oak"}],
                }
            ],
            "lights": [],
        }
        built = photo.build_scene(scene)
        # 90 deg swaps x width 4 (-2..2) and y depth 2 (-1..1) -> x span 2 (19..21), y span 4 (8..12).
        self._assert_box_close(built["things"]["item"], (19.0, 8.0, 30.0), (21.0, 12.0, 34.0))

    def test_unknown_material_and_prim_errors(self):
        with self.assertRaisesRegex(ValueError, "Unknown material"):
            photo.build_scene({"things": [{"id": "x", "prims": [{"t": "box", "a": [0, 0, 0], "b": [1, 1, 1], "m": "unobtainium"}]}]})
        with self.assertRaisesRegex(ValueError, "Invalid color override"):
            photo.build_scene({"things": [{"id": "x", "prims": [{"t": "box", "a": [0, 0, 0], "b": [1, 1, 1], "m": "paint:nothex"}]}]})
        with self.assertRaisesRegex(ValueError, "Unknown prim type"):
            photo.build_scene({"things": [{"id": "x", "prims": [{"t": "sphere", "m": "paint"}]}]})

    def test_sample_scene_loads_and_builds(self):
        sample_path = Path(__file__).resolve().parent / "sample-scene.json"
        data = json.loads(sample_path.read_text(encoding="utf-8"))
        built = photo.build_scene(data, open_ids={"door_left", "top_drawer"})
        prim_types = {p["t"] for th in data["things"] for p in th["prims"]}
        self.assertEqual(prim_types, {"box", "prism", "mesh", "cyl", "tube"})
        self.assertEqual({l["type"] for l in data["lights"]}, {"window", "strip", "lamp"})
        self.assertGreater(built["prims"], 20)


if __name__ == "__main__":
    unittest.main()
