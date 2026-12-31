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
