"""Tests for room.json and design.json schema validation and selected()."""
from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

from schema import ValidationError, can_be_together, selected, validate_design, validate_room

EXAMPLE_DIR = Path(__file__).resolve().parent.parent / "example"


def _load_example():
    room = json.loads((EXAMPLE_DIR / "room.json").read_text(encoding="utf-8"))
    design = json.loads((EXAMPLE_DIR / "design.json").read_text(encoding="utf-8"))
    return room, design


def test_example_valid():
    room, design = _load_example()
    walls = validate_room(room)
    assert len(walls) == 4
    validate_design(design, room)


def test_walls_must_close():
    room, _ = _load_example()
    room["walls"][0]["length"]["value"] = 90.0
    with pytest.raises(ValidationError) as exc:
        validate_room(room)
    assert any("close" in e for e in exc.value.errors)


def test_walls_clockwise_rejected():
    room, _ = _load_example()
    for w in room["walls"]:
        w["turn"] = -90
    with pytest.raises(ValidationError) as exc:
        validate_room(room)
    assert any("walls" in e for e in exc.value.errors)


def test_opening_out_of_wall_bounds():
    room, _ = _load_example()
    room["openings"][0]["at"] = 80
    with pytest.raises(ValidationError) as exc:
        validate_room(room)
    assert any("openings[0]" in e and "length" in e for e in exc.value.errors)


def test_openings_overlap_rejected():
    room, _ = _load_example()
    dup = copy.deepcopy(room["openings"][0])
    dup["id"] = "door2"
    dup["at"] = 50
    room["openings"].append(dup)
    with pytest.raises(ValidationError) as exc:
        validate_room(room)
    assert any("overlaps opening" in e for e in exc.value.errors)


def test_thing_overlaps_opening_rejected():
    room, _ = _load_example()
    room["things"][0]["wall"] = "front"
    room["things"][0]["at"] = 42
    with pytest.raises(ValidationError) as exc:
        validate_room(room)
    assert any("things[0]" in e and "overlaps opening" in e for e in exc.value.errors)


def test_things_overlap_rejected():
    room, _ = _load_example()
    room["things"][1]["at"] = 20  # washer overlaps sink (at 2..26)
    with pytest.raises(ValidationError) as exc:
        validate_room(room)
    assert any("things[1]" in e and "overlaps thing" in e for e in exc.value.errors)


def test_unknown_part_and_disallowed_resize():
    room, design = _load_example()
    r2 = copy.deepcopy(room)
    r2["things"][0]["part"] = "magic_box"
    with pytest.raises(ValidationError) as exc:
        validate_room(r2)
    assert any("unknown part" in e for e in exc.value.errors)

    r3 = copy.deepcopy(room)
    r3["things"][3]["size"] = [5.0, 0.3, 4.5]  # outlet width cannot change
    with pytest.raises(ValidationError) as exc:
        validate_room(r3)
    assert any("outlet" in e and "width" in e for e in exc.value.errors)

    d2 = copy.deepcopy(design)
    d2["options"][0]["parts"][0]["part"] = "unknown_cab"
    with pytest.raises(ValidationError) as exc:
        validate_design(d2, room)
    assert any("unknown part" in e for e in exc.value.errors)


def test_needs_unknown_syntax_and_cycle():
    room, design = _load_example()

    d1 = copy.deepcopy(design)
    d1["options"][3]["needs"] = "nonexistent"
    with pytest.raises(ValidationError) as exc:
        validate_design(d1, room)
    assert any("unknown option" in e for e in exc.value.errors)

    d2 = copy.deepcopy(design)
    d2["options"][3]["needs"] = "counter and ("
    with pytest.raises(ValidationError) as exc:
        validate_design(d2, room)
    assert any("syntax" in e for e in exc.value.errors)

    d3 = copy.deepcopy(design)
    d3["options"][2]["needs"] = "baskets"  # counter <-> baskets cycle
    with pytest.raises(ValidationError) as exc:
        validate_design(d3, room)
    assert any("cyclic" in e for e in exc.value.errors)


def test_camera_and_stop_clearance():
    room, design = _load_example()

    d1 = copy.deepcopy(design)
    d1["views"][0]["eye"] = [60, 76, 62]  # 8" from front wall (y=84) < 10"
    with pytest.raises(ValidationError) as exc:
        validate_design(d1, room)
    assert any("views[0].eye" in e and "10" in e for e in exc.value.errors)

    d2 = copy.deepcopy(design)
    d2["stops"][0]["eye"] = [40, 34, 20]  # 6" from washer (y=0..28) < 10"
    with pytest.raises(ValidationError) as exc:
        validate_design(d2, room)
    assert any("stops[0].eye" in e and "washer" in e for e in exc.value.errors)

    d3 = copy.deepcopy(design)
    d3["stops"][0]["eye"] = [120, 40, 62]  # outside room
    with pytest.raises(ValidationError) as exc:
        validate_design(d3, room)
    assert any("outside" in e for e in exc.value.errors)


def test_selected_group_and_needs_resolution():
    _, design = _load_example()
    # Group exclusion: last wins in list order
    assert selected(design, ["upper", "open_shelf"]) == {"open_shelf"}
    # Chained needs dropped when requirement missing or excluded
    assert selected(design, ["baskets", "lights"]) == set()
    assert selected(design, ["open_shelf", "lights"]) == {"open_shelf"}
    assert selected(design, ["upper", "lights", "counter", "baskets"]) == {
        "upper", "lights", "counter", "baskets"
    }
    assert not can_be_together(design, "upper", "open_shelf")
    assert not can_be_together(design, "open_shelf", "lights")
    assert can_be_together(design, "upper", "lights")
    assert can_be_together(design, "counter", "baskets")
