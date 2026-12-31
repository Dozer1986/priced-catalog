"""Tests for all registered parts, finishes, and room examples."""
from __future__ import annotations

import json
import math
from pathlib import Path

import pytest

from partslib import FINISHES, PARTS
from schema import validate_design, validate_room

ROOT = Path(__file__).resolve().parent.parent

EXPECTED_PARTS = {
    # laundry
    "laundry_sink", "washer_top", "dryer", "outlet", "ceiling_dome",
    "wall_cabinet", "base_cabinet", "shelf", "counter", "hamper", "led_strip", "hanging_rod",
    # living
    "high_top_table", "stool_back", "bar_cabinet", "under_counter_fridge", "sofa", "lounge_chair",
    "tv", "bookcase", "file_cabinet", "desk", "office_chair", "floor_lamp", "pendant",
    "side_table", "rug", "picture_frame", "ceiling_can",
    # bath
    "vanity", "toilet", "tub", "shower", "mirror", "sconce", "towel_bar", "medicine_cabinet", "faucet",
    # kitchen
    "range", "fridge", "dishwasher", "hood", "sink_base", "drawer_base", "tall_cabinet",
    "corner_base", "counter_run", "island",
}

EXPECTED_FINISHES = {"paint", "plank", "base", "tile", "shiplap", "carpet", "wood_panel", "floor_tile"}


def test_every_registered_part_has_valid_default_size():
    assert EXPECTED_PARTS.issubset(PARTS.keys())
    assert EXPECTED_FINISHES.issubset(FINISHES.keys())
    for name, spec in PARTS.items():
        assert len(spec.default_size) == 3, f"{name}: default_size must be 3-tuple"
        assert all(isinstance(v, float) and math.isfinite(v) and v > 0 for v in spec.default_size), (
            f"{name}: invalid default_size {spec.default_size}"
        )
        assert len(spec.resizable) == 3, f"{name}: resizable must be 3-tuple"
        assert callable(spec.build)


@pytest.mark.parametrize("example_dir", ["example", "example-bar", "example-bath", "example-kitchen"])
def test_examples_validate(example_dir: str):
    base = ROOT / example_dir
    room = json.loads((base / "room.json").read_text(encoding="utf-8"))
    design = json.loads((base / "design.json").read_text(encoding="utf-8"))
    walls = validate_room(room)
    assert len(walls) >= 4
    validate_design(design, room)


def test_get_palette_caches_within_scene_and_rebuilds_on_new_scene(monkeypatch: pytest.MonkeyPatch):
    import sys
    import types

    created_mats: list[str] = []

    class FakeInput:
        def __init__(self, val=0.0):
            self.default_value = val

    class FakeSockets(dict):
        def __missing__(self, key):
            val = FakeInput()
            self[key] = val
            return val

    class FakeNode:
        def __init__(self):
            self.inputs = FakeSockets()
            self.outputs = FakeSockets()
            self.image = None
            self.interpolation = "Linear"
            self.operation = ""

    class FakeNodes(dict):
        def __init__(self):
            super().__init__({"Principled BSDF": FakeNode()})

        def new(self, kind):
            return FakeNode()

    class FakeNodeTree:
        def __init__(self):
            self.nodes = FakeNodes()

        def links_new(self, *a):
            pass

        @property
        def links(self):
            return types.SimpleNamespace(new=lambda *a: None)

    class FakeMaterial:
        def __init__(self, name: str, token: object | None = None):
            self._name = name
            self._token = token or object()
            self.freed = False
            self.use_nodes = False
            self.node_tree = FakeNodeTree()

        def __eq__(self, other):
            return isinstance(other, FakeMaterial) and self._token is other._token

        def wrapper(self):
            w = FakeMaterial(self._name, self._token)
            w.freed = self.freed
            w.node_tree = self.node_tree
            return w

        @property
        def name(self):
            if self.freed:
                raise ReferenceError("StructRNA of type Material has been removed")
            return self._name

    class FakeMaterials(dict):
        def new(self, name: str):
            created_mats.append(name)
            m = FakeMaterial(name)
            self[name] = m
            return m.wrapper()

        def get(self, name: str, default=None):
            m = super().get(name)
            return m.wrapper() if m is not None else default

    class FakeImage:
        def __init__(self, name):
            self.name = name
            self.colorspace_settings = types.SimpleNamespace(name="")
            self.pixels = None

    class FakeImages(dict):
        def new(self, name, w, h, float_buffer=False):
            im = FakeImage(name)
            self[name] = im
            return im

    fake_bpy = types.ModuleType("bpy")
    fake_bpy.types = types.SimpleNamespace(Material=FakeMaterial)
    fake_bpy.data = types.SimpleNamespace(materials=FakeMaterials(), images=FakeImages())
    fake_mathutils = types.ModuleType("mathutils")
    fake_mathutils.Matrix = object
    fake_mathutils.Vector = object
    fake_mathutils.noise = types.SimpleNamespace()

    monkeypatch.setitem(sys.modules, "bpy", fake_bpy)
    monkeypatch.setitem(sys.modules, "bmesh", types.ModuleType("bmesh"))
    monkeypatch.setitem(sys.modules, "mathutils", fake_mathutils)
    monkeypatch.delitem(sys.modules, "partslib._geo", raising=False)

    import partslib._geo as geo

    p1 = geo.get_palette()
    # Collection lookup returns a distinct wrapper object (`is` is False, `==` is True)
    assert fake_bpy.data.materials.get("rs_blue") is not p1["blue"]
    assert fake_bpy.data.materials.get("rs_blue") == p1["blue"]
    p2 = geo.get_palette()
    assert p1 is p2
    assert created_mats.count("rs_blue") == 1

    # Simulate scene reset: old materials are freed and bpy.data.materials is empty
    for m in p1.values():
        m.freed = True
    fake_bpy.data.materials.clear()
    p3 = geo.get_palette()
    assert p3 is not p1
    assert created_mats.count("rs_blue") == 2
    assert fake_bpy.data.materials.get("rs_blue") == p3["blue"]
