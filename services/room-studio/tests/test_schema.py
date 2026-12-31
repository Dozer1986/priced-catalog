"""Tests for room.json and design.json schema validation and selected()."""
from __future__ import annotations

import copy
import json
import re
from pathlib import Path

import pytest

from schema import ValidationError, can_be_together, selected, split_removable, validate_design, validate_room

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
    r3["things"][3]["size"] = [2.75, 1.5, 4.5]  # outlet depth cannot change
    with pytest.raises(ValidationError) as exc:
        validate_room(r3)
    assert any("outlet" in e and "depth" in e for e in exc.value.errors)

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


def test_parts_may_not_meet_in_a_corner():
    room, design = _load_example()
    # 20" deep from the left wall's end reaches the sink on the back wall
    design["options"].append({"id": "corner", "name": "Corner", "parts": [
        {"part": "base_cabinet", "wall": "left", "at": 58, "z": 0, "size": [24, 20, 34.5]}]})
    with pytest.raises(ValidationError) as exc:
        validate_design(design, room)
    assert any("'corner'" in e and "overlapping" in e for e in exc.value.errors)


def test_removed_thing_makes_room_for_what_needs_the_removal():
    room, design = _load_example()
    design["options"] = [
        {"id": "sink_out", "name": "Sink out", "remove": ["sink"], "parts": []},
        {"id": "cab", "name": "Cabinet", "needs": "sink_out", "parts": [
            {"part": "base_cabinet", "wall": "back", "at": 2, "z": 0}]},
    ]
    design["looks"] = []
    validate_design(design, room)
    full, fixed = split_removable(design, room)
    assert "sink" not in [t["id"] for t in fixed["things"]]
    assert selected(full, ["keep_sink"]) == {"keep_sink"}
    assert selected(full, ["keep_sink", "sink_out", "cab"]) == {"sink_out", "cab"}
    # `cab` without what it needs is not on, so it must not count anywhere
    assert selected(full, ["keep_sink", "cab"]) == {"keep_sink"}

    design["options"][1].pop("needs")
    with pytest.raises(ValidationError) as exc:
        validate_design(design, room)
    assert any("keep_sink" in e for e in exc.value.errors)


def test_not_sees_resolved_options():
    opts = {"options": [{"id": "x", "needs": "not a"}, {"id": "a", "needs": "b"}, {"id": "b"}]}
    assert selected(opts, ["x", "a"]) == {"x"}  # `a` is off because `b` is
    assert selected(opts, ["x", "a", "b"]) == {"a", "b"}


def test_near_must_fit_together():
    room, design = _load_example()
    design["options"][1]["near"] = ["upper"]  # same group
    with pytest.raises(ValidationError) as exc:
        validate_design(design, room)
    assert any(".near" in e for e in exc.value.errors)


def test_free_standing_thing():
    room, design = _load_example()
    table = {"part": "base_cabinet", "wall": "front", "at": 40, "z": 0, "off": 20, "size": [24, 20, 34.5]}
    design["options"].append({"id": "table", "name": "Table", "parts": [table]})
    design["views"][0]["eye"], design["views"][1]["eye"], design["stops"], design["walk"] = [84, 74, 62], [84, 60, 62], [], None
    validate_design(design, room)
    for bad, word in (({"off": 45}, "overlapping|overlaps"), ({"off": 80}, "sticks out"), ({"off": -1}, ".off")):
        design["options"][-1]["parts"] = [{**table, **bad}]
        with pytest.raises(ValidationError) as exc:
            validate_design(design, room)
        assert any(re.search(word, e) for e in exc.value.errors), bad


def test_option_finish_is_one_a_wall_can_get():
    room, design = _load_example()
    fin = next(o["finish"] for o in design["options"] if o.get("finish"))
    fin.clear()
    fin.update({"kind": "wall_paint", "wall": room["walls"][0]["id"], "from": 4, "to": 90, "color": "#94a28d"})
    validate_design(design, room)
    fin["board"] = 6
    with pytest.raises(ValidationError, match="does not know"):
        validate_design(design, room)
    del fin["board"]
    fin["kind"] = "paint"  # only a material: rendering would crash
    with pytest.raises(ValidationError, match="not a wall finish"):
        validate_design(design, room)


def test_small_closure_gap_accepted_and_closed_and_large_rejected():
    room, _ = _load_example()
    # 0.2" difference between opposite walls passes and closes corners, keeping typed length in room.json
    room_ok = copy.deepcopy(room)
    room_ok["walls"][2]["length"]["value"] = 96.2
    walls = validate_room(room_ok)
    assert room_ok["walls"][2]["length"]["value"] == 96.2
    for i in range(len(walls)):
        nxt = walls[(i + 1) % len(walls)]
        assert abs(walls[i].end[0] - nxt.start[0]) < 1e-9
        assert abs(walls[i].end[1] - nxt.start[1]) < 1e-9
    assert abs(walls[-1].end[0] - walls[0].start[0]) < 1e-9
    assert abs(walls[-1].end[1] - walls[0].start[1]) < 1e-9

    # 2.5" difference exceeds MAX_CLOSURE_GAP_IN = 2.0 and is rejected
    room_bad = copy.deepcopy(room)
    room_bad["walls"][2]["length"]["value"] = 98.5
    with pytest.raises(ValidationError, match="close"):
        validate_room(room_bad)


def test_incomplete_design_and_room_validation():
    room, design = _load_example()

    bad_cases = [
        ("finish.tile", lambda d: d["options"][4]["finish"].update({"tile": [-1, 2]})),
        ("finish.board", lambda d: d["options"][5]["finish"].update({"board": 0})),
        ("finish.trim", lambda d: d["options"][5]["finish"].update({"trim": "yes"})),
        ("finish.base_height", lambda d: d["options"][5]["finish"].update({"base_height": -1})),
        ("parts.doors", lambda d: d["options"][0]["parts"][0].update({"doors": 3})),
        ("parts.round", lambda d: d["options"][2]["parts"][0].update({"round": -2})),
        ("parts.brackets", lambda d: d["options"][2]["parts"][0].update({"brackets": "yes"})),
        ("option.text", lambda d: d["options"][0].update({"text": 123})),
        ("option.group", lambda d: d["options"][0].update({"group": ["a"]})),
        ("views.name", lambda d: d["views"][0].update({"name": ""})),
        ("stops.name", lambda d: d["stops"][0].update({"name": "  "})),
    ]
    for label, mutate in bad_cases:
        d_bad = copy.deepcopy(design)
        mutate(d_bad)
        with pytest.raises(ValidationError):
            validate_design(d_bad, room)

    r_bad = copy.deepcopy(room)
    r_bad["things"][0]["doors"] = "two"
    with pytest.raises(ValidationError):
        validate_room(r_bad)

    d_panel = copy.deepcopy(design)
    d_panel["options"][5]["finish"] = {
        "kind": "wood_panel", "wall": "back", "from": 0, "to": 96, "panel": -4,
    }
    with pytest.raises(ValidationError):
        validate_design(d_panel, room)


def test_surfaces_lights_taped_and_keyword_option_id_validation():
    room, design = _load_example()

    for key, bad_fin in (("walls", "tile"), ("walls", "base"), ("floor", "wall_paint"), ("ceiling", "shiplap"), ("base", "paint")):
        r_bad = copy.deepcopy(room)
        r_bad["surfaces"][key]["finish"] = bad_fin
        with pytest.raises(ValidationError):
            validate_room(r_bad)

    r_light = copy.deepcopy(room)
    r_light["lights"][0]["part"] = "laundry_sink"
    with pytest.raises(ValidationError, match="ceiling-mounted"):
        validate_room(r_light)

    for mutate in (
        lambda r: r["openings"][0].update({"taped": "width"}),
        lambda r: r["openings"][0].update({"taped": ["bogus"]}),
        lambda r: r["things"][0].update({"taped": None}),
        lambda r: r["things"][0].update({"taped": ["bogus"]}),
    ):
        r_bad = copy.deepcopy(room)
        mutate(r_bad)
        with pytest.raises(ValidationError, match="taped"):
            validate_room(r_bad)

    r_thing_off = copy.deepcopy(room)
    r_thing_off["things"][0]["taped"] = ["off"]
    validate_room(r_thing_off)

    for kw in ("and", "or", "not", "class"):
        d_bad = copy.deepcopy(design)
        d_bad["options"].append({"id": kw, "name": "Bad id"})
        with pytest.raises(ValidationError):
            validate_design(d_bad, room)


def test_ids_reject_unsafe_characters():
    room, design = _load_example()

    for bad_id in ("../escape", "a.b", "a/b", "has space", ""):
        for section, key in (("walls", 0), ("openings", 0), ("things", 0), ("lights", 0)):
            r_bad = copy.deepcopy(room)
            r_bad[section][key]["id"] = bad_id
            with pytest.raises(ValidationError):
                validate_room(r_bad)
        for section in ("views", "stops"):
            d_bad = copy.deepcopy(design)
            d_bad[section][0]["id"] = bad_id
            with pytest.raises(ValidationError):
                validate_design(d_bad, room)


def test_walk_path_validation():
    room, design = _load_example()

    # Unknown view
    d_view = copy.deepcopy(design)
    d_view["walk"] = {"view": "no_such_view", "points": [[54, 72], [44, 56], [30, 40]]}
    with pytest.raises(ValidationError) as exc:
        validate_design(d_view, room)
    assert any("walk.view" in e for e in exc.value.errors)

    # Wrong point count
    for bad_pts in ([[50, 50]], [[50, 50], [45, 50], [40, 50], [35, 50], [30, 50]]):
        d_pts = copy.deepcopy(design)
        d_pts["walk"] = {"view": "counter", "points": bad_pts}
        with pytest.raises(ValidationError) as exc:
            validate_design(d_pts, room)
        assert any("walk.points" in e for e in exc.value.errors)

    # Outside room
    d_out = copy.deepcopy(design)
    d_out["walk"] = {"view": "counter", "points": [[60, 60], [110, 60]]}
    with pytest.raises(ValidationError) as exc:
        validate_design(d_out, room)
    assert any("outside" in e for e in exc.value.errors)

    # Too near solid room thing (washer at y=0..28 -> y=34 is 6" < 9")
    d_thing = copy.deepcopy(design)
    d_thing["walk"] = {"view": "counter", "points": [[50, 50], [45, 34]]}
    with pytest.raises(ValidationError) as exc:
        validate_design(d_thing, room)
    assert any("washer" in e and "9" in e for e in exc.value.errors)

    # Too near option part reaching < 65" (counter at x=0..18, y=32..80 -> x=24 is 6" < 9")
    d_opt = copy.deepcopy(design)
    d_opt["walk"] = {"view": "counter", "points": [[40, 55], [24, 55]]}
    with pytest.raises(ValidationError) as exc:
        validate_design(d_opt, room)
    assert any("counter" in e and "9" in e for e in exc.value.errors)

    # High part >= 65" (rod at z=72..74 on left wall x=0..12, y=32..68) does not block walk
    d_high = copy.deepcopy(design)
    d_high["options"] = [o for o in d_high["options"] if o["id"] not in ("counter", "baskets", "rod")]
    d_high["looks"] = []
    d_high["options"].append({"id": "high_rod", "name": "High rod", "parts": [
        {"part": "hanging_rod", "wall": "left", "at": 16, "z": 72, "size": [36, 12, 2]}]})
    d_high["walk"] = {"view": "counter", "points": [[36, 55], [8, 55]]}
    validate_design(d_high, room)
