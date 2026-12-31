"""Tests for price.py (hand-computed totals, rounding, smallest visit, drying days, needs, remove, fetch)."""
from __future__ import annotations

import copy
import json
import re
from pathlib import Path

import pytest

from build_page import build_page
from price import is_final_price, option_days, option_price, parse_kamo_rates, quote, untaped_options
from schema import ValidationError, validate_design

EXAMPLE_DIR = Path(__file__).resolve().parent.parent / "example"


def _example_data():
    room = json.loads((EXAMPLE_DIR / "room.json").read_text(encoding="utf-8"))
    design = json.loads((EXAMPLE_DIR / "design.json").read_text(encoding="utf-8"))
    prices = json.loads((EXAMPLE_DIR / "prices.json").read_text(encoding="utf-8"))
    return room, design, prices


def test_hand_computed_rounding_half_up_and_private_lines():
    # skilled=80, basic=50, specialty=110, fee=0.15, tax=0.07 -> mult=1.22
    prices = {
        "area": "Example",
        "read_on": "2026-12-30",
        "rates": {"basic": 50, "skilled": 80, "specialty": 110},
        "drive": 100,
        "smallest_visit": 150,
        "material_fee": 0.15,
        "sales_tax": 0.07,
    }
    # 0 * 80 + 25 * 1.22 = 30.5 -> round half up gives 31 (whereas Python round(30.5) == 30)
    opt_half_up = {"id": "a", "name": "A", "hours": 0, "materials": 25}
    assert option_price(opt_half_up, prices) == 31

    # Private lines included, different work rates allowed:
    # main: 2 * 80 + 100 * 1.22 = 160 + 122 = 282
    # priv1: 1 * 50 + 10 * 1.22 = 50 + 12.2 = 62.2
    # priv2: 0.5 * 110 = 55
    # sum = 399.2 -> 399
    opt_priv = {
        "id": "b",
        "name": "B",
        "hours": 2,
        "materials": 100,
        "private": [
            {"name": "prep", "hours": 1, "materials": 10, "work": "basic"},
            {"name": "wire", "hours": 0.5, "work": "specialty"},
        ],
    }
    assert option_price(opt_priv, prices) == 399


def test_quote_empty_smallest_visit_and_drying_days():
    _, design, prices = _example_data()

    # Nothing chosen -> 0 total, 0 days
    q0 = quote(design, prices, [])
    assert q0["total"] == 0
    assert q0["days"] == 0
    assert q0["travel"] == 0

    # Smallest visit applies when chosen options + travel < smallest_visit
    tiny_prices = {**prices, "drive": 0, "smallest_visit": 200}
    # rod: 1h * 80 + 40 * 1.22 = 80 + 48.8 = 128.8 -> 129; 1 day, travel=0 -> clamped to 200
    q_tiny = quote(design, tiny_prices, ["rod"])
    assert q_tiny["subtotal"] == 129
    assert q_tiny["days"] == 1
    assert q_tiny["travel"] == 0
    assert q_tiny["min_adjustment"] == 71
    assert q_tiny["total"] == 200

    # Drying days takes the LARGEST drying_days among selected options, not the sum:
    # tile (4h, dry=1) + long_tile (4h, dry=1) -> 8h => ceil(8/8)=1 work day + max(1, 1)=1 dry day = 2 days
    # tile: 4*80 + 280*1.22 = 320 + 341.6 = 661.6 -> 662
    # long_tile: 4*80 + 210*1.22 = 320 + 256.2 = 576.2 -> 576
    # travel: 2 * 100 = 200; total = 662 + 576 + 200 = 1438
    q_dry = quote(design, prices, ["tile", "long_tile"])
    assert q_dry["work_days"] == 1
    assert q_dry["drying_days"] == 1
    assert q_dry["days"] == 2
    assert q_dry["travel"] == 200
    assert q_dry["total"] == 662 + 576 + 200


def test_needs_not_met_and_removed_thing():
    room, design, prices = _example_data()

    # baskets needs counter; lights needs upper. Passing them alone yields empty selection -> $0, 0 days
    q_unmet = quote(design, prices, ["baskets", "lights"])
    assert q_unmet["selected"] == []
    assert q_unmet["total"] == 0
    assert q_unmet["days"] == 0

    # open_shelf + lights -> open_shelf excludes upper, so lights is dropped
    q_excl = quote(design, prices, ["upper", "open_shelf", "lights"])
    assert q_excl["selected"] == ["open_shelf"]
    # open_shelf: 1.5*80 + 90*1.22 = 120 + 109.8 = 229.8 -> 230; 1 day + 100 drive = 330
    assert q_excl["total"] == 330
    assert q_excl["days"] == 1

    # Option with remove=["sink"] counts once selected; private lines included in shiplap
    # cabinet: 3*80 + 350*1.22 = 240 + 427 = 667 (3h)
    # shiplap: 4*80 + (290+5)*1.22 = 320 + 359.9 = 679.9 -> 680 (4h)
    # total hours = 7 -> 1 day, travel = 100, total = 667 + 680 + 100 = 1447
    q_rm = quote(design, prices, ["cabinet", "shiplap"])
    assert q_rm["selected"] == ["shiplap", "cabinet"]
    assert q_rm["days"] == 1
    assert q_rm["total"] == 1447


def test_schema_validates_new_option_fields():
    room, design, _ = _example_data()

    bad1 = copy.deepcopy(design)
    bad1["options"][0]["hours"] = -1
    with pytest.raises(ValidationError):
        validate_design(bad1, room)

    bad2 = copy.deepcopy(design)
    bad2["options"][0]["work"] = "master"
    with pytest.raises(ValidationError):
        validate_design(bad2, room)

    bad3 = copy.deepcopy(design)
    bad3["options"][0]["drying_days"] = 1.5
    with pytest.raises(ValidationError):
        validate_design(bad3, room)

    bad4 = copy.deepcopy(design)
    bad4["options"][0]["private"] = [{"name": ""}]
    with pytest.raises(ValidationError):
        validate_design(bad4, room)


def test_parse_kamo_rates_and_missing_number_fails_loudly():
    sample = """
    Type of work, per hour | Alpha | Beta | What it covers
    Basic | $40 | $45 | Prep
    Skilled | $70 | $75 | Carpentry
    Specialty | $95 | $105 | Electrical
    Drive, cost per trip | $120 | $180 | Miles
    Added to a job | Amount | How it works
    Smallest visit | $110.00 | Minimum
    Buying materials (material fee) | 15% | Fee
    Sales tax on materials | 7% | Tax
    """
    parsed = parse_kamo_rates(sample, "beta", read_on="2026-12-30")
    assert parsed == {
        "area": "Beta",
        "read_on": "2026-12-30",
        "rates": {"basic": 45, "skilled": 75, "specialty": 105},
        "drive": 180,
        "smallest_visit": 110,
        "material_fee": 0.15,
        "sales_tax": 0.07,
    }

    missing_drive = sample.replace("$180", "")
    with pytest.raises(ValueError):
        parse_kamo_rates(missing_drive, "beta")


def test_option_days_quarter_rounding_and_no_hours_leak_in_page(tmp_path: Path):
    room, design, prices = _example_data()

    assert option_days({"hours": 0}) == 0.0
    assert option_days({"hours": 0.5}) == 0.25
    assert option_days({"hours": 1.5}) == 0.25
    assert option_days({"hours": 3.0}) == 0.5
    assert option_days({"hours": 5.0}) == 0.75
    assert option_days({"hours": 7.0}) == 1.0
    assert option_days({"hours": 1.3, "private": [{"name": "prep", "hours": 1.7}]}) == 0.5

    # Option's own price still uses exact hours (1.5h * $80 + 90 * 1.22 = 229.8 -> 230)
    assert option_price({"id": "x", "name": "X", "hours": 1.5, "materials": 90}, prices) == 230

    # Quote sums quarter-rounded option days: five 1h options -> 5 * 0.25 = 1.25 -> 2 work days
    d5 = {
        "version": 1,
        "title": "Five",
        "options": [{"id": f"o{i}", "name": f"O{i}", "hours": 1, "materials": 0} for i in range(5)],
    }
    q5 = quote(d5, prices, [f"o{i}" for i in range(5)])
    assert q5["work_days"] == 2
    assert q5["days"] == 2
    assert q5["travel"] == 200

    # Build a self-contained HTML page with fractional hours (1.3 + 0.4 private = 1.7h -> 0.2125d, 3.1h -> 0.3875d)
    # and assert no exact hours-derived number appears in DATA or CSS.
    job_dir = tmp_path / "job"
    (job_dir / "site" / "img" / "sink").mkdir(parents=True)
    (job_dir / "site" / "img" / "counter").mkdir(parents=True)
    (job_dir / "site" / "img" / "middle").mkdir(parents=True)
    tiny_webp = b"RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x000\x00\x00\x9d\x01*\x01\x00\x01\x00\x00\x00"
    for vid in ("sink", "counter", "middle"):
        (job_dir / "site" / "img" / vid / "room.webp").write_bytes(tiny_webp)
    boxes = {
        "LIGHTS": [],
        "KEEP": {},
        "views": {
            "sink": {"size": [100, 100], "layers": {"room": [0, 0, 100, 100]}, "stack": [["room", "over", []]]},
            "counter": {"size": [100, 100], "layers": {"room": [0, 0, 100, 100]}, "stack": [["room", "over", []]]},
            "middle": {"size": [100, 100], "layers": {"room": [0, 0, 100, 100]}, "stack": [["room", "over", []]]},
        },
    }
    d_page = copy.deepcopy(design)
    d_page["options"] = [
        {"id": "opt_a", "name": "Opt A", "hours": 1.3, "materials": 100, "private": [{"name": "prep", "hours": 0.4}]},
        {"id": "opt_b", "name": "Opt B", "hours": 3.1, "materials": 50},
    ]
    d_page["looks"] = [{"name": "Both", "options": ["opt_a", "opt_b"]}]
    (job_dir / "room.json").write_text(json.dumps(room), encoding="utf-8")
    (job_dir / "design.json").write_text(json.dumps(d_page), encoding="utf-8")
    (job_dir / "prices.json").write_text(json.dumps(prices), encoding="utf-8")
    (job_dir / "site" / "boxes.json").write_text(json.dumps(boxes), encoding="utf-8")

    html_path = build_page(job_dir)
    bare = re.sub(r"data:[\w/+-]+;base64,[A-Za-z0-9+/=]+", "", html_path.read_text(encoding="utf-8"))
    for secret_num in ("1.3", "0.4", "1.7", "0.1625", "0.05", "0.2125", "3.1", "0.3875"):
        assert not re.search(rf"(?<![0-9.]){re.escape(secret_num)}(?![0-9])", bare), (
            f"Leaked exact hours-derived number {secret_num} in HTML"
        )
    assert "--d_opt_a:0.25" in bare
    assert "--d_opt_b:0.5" in bare
    m = re.search(r"const\s+DATA\s*=\s*(\{.*?\});", bare, re.S)
    assert m is not None
    data = json.loads(m.group(1))
    assert "d" not in data["OPTIONS"]["opt_a"]
    assert "d" not in data["OPTIONS"]["opt_b"]


def test_is_final_price_checks_walls_ceiling_openings_and_things():
    room, design, _ = _example_data()
    # Example room has ceiling=taped, back=taped, sink/washer/dryer=fitted, outlet1=guessed
    # Options on back depend on sink/washer/dryer -> NOT final yet
    assert not is_final_price(room, design, ["upper"])
    assert not is_final_price(room, design, ["tile"])
    assert not is_final_price(room, design, ["shiplap"])
    assert not is_final_price(room, design, ["cabinet"])

    # Tape sink and washer (near upper at 2..26), keep distant dryer (at 60..89) fitted.
    # Because upper sits at at=2 (< 10" from left wall corner), left wall and outlet1 must also be taped.
    r_taped = copy.deepcopy(room)
    r_taped["things"][0]["source"] = "taped"  # sink
    r_taped["things"][1]["source"] = "taped"  # washer
    assert not is_final_price(r_taped, design, ["upper"])
    r_taped["walls"][3]["length"]["source"] = "taped"  # left wall
    r_taped["things"][3]["source"] = "taped"  # outlet1
    assert is_final_price(r_taped, design, ["upper"])
    # tile and shiplap span full back wall behind fitted dryer -> still NOT final
    assert not is_final_price(r_taped, design, ["tile"])
    assert not is_final_price(r_taped, design, ["shiplap"])

    # Tape dryer too -> tile and shiplap are final when ceiling is taped
    r_taped["things"][2]["source"] = "taped"
    assert is_final_price(r_taped, design, ["tile"])
    assert is_final_price(r_taped, design, ["shiplap"])

    # Untaped ceiling -> shiplap (to=96) is NOT final, while upper (z=54, h=30 -> 84) and tile (to=54) ARE final
    r_no_ceil = copy.deepcopy(r_taped)
    r_no_ceil["ceiling"]["source"] = "fitted"
    assert not is_final_price(r_no_ceil, design, ["shiplap"])
    assert is_final_price(r_no_ceil, design, ["upper"])
    assert is_final_price(r_no_ceil, design, ["tile"])

    # Opening on taped wall: window at right (at=30..60, z=44..80)
    r_win = copy.deepcopy(r_taped)
    r_win["walls"][1]["length"]["source"] = "taped"
    d_win = copy.deepcopy(design)
    d_win["options"] = [
        {"id": "low_tile", "name": "Low tile", "finish": {"kind": "tile", "wall": "right", "from": 0, "to": 30}},
        {"id": "high_shelf", "name": "Near win", "parts": [{"part": "shelf", "wall": "right", "at": 4, "z": 50, "size": [20, 10, 1.5]}]},
        {"id": "far_shelf", "name": "Far win", "parts": [{"part": "shelf", "wall": "right", "at": 4, "z": 50, "size": [10, 10, 1.5]}]},
    ]
    d_win["looks"] = []
    # window is fitted (z/height untaped) -> low_tile unclear, high_shelf within 10" -> both NOT final; far_shelf > 10" away -> final
    assert untaped_options(r_win, d_win) == {"low_tile", "high_shelf"}
    # Taping window z & height clarifies low_tile does not overlap 44..80, while high_shelf still needs window.at/width
    r_win["openings"][1]["taped"] = ["z", "height"]
    assert untaped_options(r_win, d_win) == {"high_shelf"}
    # Taping entire window makes all three final
    r_win["openings"][1]["source"] = "taped"
    assert untaped_options(r_win, d_win) == set()

    # Free-standing part (off > 0) depends on perpendicular walls, and corner-adjacent part depends on corner things/openings
    r_adj = copy.deepcopy(r_taped)
    r_adj["walls"][1]["length"]["source"] = "fitted"  # right wall untaped
    r_adj["openings"][1]["source"] = "fitted"  # window on right
    d_adj = copy.deepcopy(design)
    d_adj["options"] = [
        {"id": "freestanding", "name": "Island", "parts": [{"part": "island", "wall": "back", "at": 30, "off": 40, "z": 0, "size": [30, 20, 36]}]},
        {"id": "near_right", "name": "Corner shelf", "parts": [{"part": "shelf", "wall": "back", "at": 70, "z": 60, "size": [24, 10, 1.5]}]},
    ]
    d_adj["looks"] = []
    # right wall is untaped -> both freestanding (off=40) and near_right (at=70..94, <10" from right) are untaped
    assert untaped_options(r_adj, d_adj) == {"freestanding", "near_right"}
    r_adj["walls"][1]["length"]["source"] = "taped"
    # right wall taped, window on right at=30..60 is far (> 20") from back/right corner -> both final
    assert untaped_options(r_adj, d_adj) == set()
    # Add an untaped thing on right wall near the back/right corner (at=2..16) -> near_right becomes untaped
    r_adj["things"].append({"id": "corner_cab", "part": "base_cabinet", "wall": "right", "at": 2, "z": 0, "size": [14, 16, 34.5], "source": "fitted"})
    assert "near_right" in untaped_options(r_adj, d_adj)
