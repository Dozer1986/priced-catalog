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
    m = re.search(r"const\s+DATA\s*=\s*", bare)
    assert m is not None
    data, _ = json.JSONDecoder().raw_decode(bare, m.end())
    assert "d" not in data["OPTIONS"]["opt_a"]
    assert "d" not in data["OPTIONS"]["opt_b"]


def test_is_final_price_checks_walls_ceiling_openings_and_things():
    room, design, _ = _example_data()

    # 1. An option with no part and no finish depends on nothing measured
    d_bare = copy.deepcopy(design)
    d_bare["options"] = [{"id": "consult", "name": "Design consult", "hours": 1, "materials": 0}]
    d_bare["looks"] = []
    assert is_final_price(room, d_bare, ["consult"])

    # 2. Every wall length and the ceiling height must be taped (even an opposite untaped wall blocks final price)
    r_all_taped = copy.deepcopy(room)
    r_all_taped["ceiling"]["source"] = "taped"
    for w in r_all_taped["walls"]:
        w["length"]["source"] = "taped"
    for op in r_all_taped["openings"]:
        op["source"] = "taped"
    for th in r_all_taped["things"]:
        th["source"] = "taped"
    assert is_final_price(r_all_taped, design, ["upper"])

    r_no_ceil = copy.deepcopy(r_all_taped)
    r_no_ceil["ceiling"]["source"] = "fitted"
    assert not is_final_price(r_no_ceil, design, ["upper"])

    r_opp_wall = copy.deepcopy(r_all_taped)
    r_opp_wall["walls"][2]["length"]["source"] = "fitted"  # front wall (opposite back)
    assert not is_final_price(r_opp_wall, design, ["upper"])

    # 3. Attached option checks touched walls + their two neighbors, ignoring opposite wall openings/things
    r_opp_door = copy.deepcopy(r_all_taped)
    r_opp_door["openings"][0]["source"] = "fitted"  # door on opposite front wall
    assert is_final_price(r_opp_door, design, ["upper"])

    r_adj_win = copy.deepcopy(r_all_taped)
    r_adj_win["openings"][1]["source"] = "fitted"  # window on neighboring right wall
    assert not is_final_price(r_adj_win, design, ["upper"])

    r_adj_outlet = copy.deepcopy(r_all_taped)
    r_adj_outlet["things"][3]["source"] = "guessed"  # outlet1 on neighboring left wall
    assert not is_final_price(r_adj_outlet, design, ["upper"])

    # 4. Option with a free-standing part (off > 0) checks every opening and thing in the room
    d_free = copy.deepcopy(design)
    d_free["options"] = [
        {"id": "freestanding", "name": "Island", "parts": [{"part": "island", "wall": "back", "at": 30, "off": 40, "z": 0, "size": [30, 20, 36]}]},
    ]
    d_free["looks"] = []
    assert is_final_price(r_all_taped, d_free, ["freestanding"])
    assert not is_final_price(r_opp_door, d_free, ["freestanding"])

    # 5. Free-standing thing (off > 0) requires "off" in taped or source == "taped"
    r_free_thing = copy.deepcopy(r_all_taped)
    r_free_thing["things"].append(
        {"id": "stool1", "part": "stool_back", "wall": "front", "at": 10, "off": 24, "z": 0, "size": [17, 18, 41], "source": "fitted", "taped": ["at", "w", "d", "h"]}
    )
    assert not is_final_price(r_free_thing, d_free, ["freestanding"])
    r_free_thing["things"][-1]["taped"].append("off")
    assert is_final_price(r_free_thing, d_free, ["freestanding"])
    r_free_thing["things"][-1]["taped"] = []
    r_free_thing["things"][-1]["source"] = "taped"
    assert is_final_price(r_free_thing, d_free, ["freestanding"])


def test_build_page_escapes_script_tag_in_title(tmp_path: Path):
    from html.parser import HTMLParser
    from check_page import _check_html_forbidden

    room, design, prices = _example_data()
    evil_title = 'Laundry }; </script><script>alert(1)</script>'
    d_evil = copy.deepcopy(design)
    d_evil["title"] = evil_title

    job_dir = tmp_path / "job"
    for vid in ("sink", "counter", "middle"):
        (job_dir / "site" / "img" / vid).mkdir(parents=True)
        (job_dir / "site" / "img" / vid / "room.webp").write_bytes(
            b"RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x000\x00\x00\x9d\x01*\x01\x00\x01\x00\x00\x00"
        )
    boxes = {
        "LIGHTS": [],
        "KEEP": {},
        "views": {
            "sink": {"size": [100, 100], "layers": {"room": [0, 0, 100, 100]}, "stack": [["room", "over", []]]},
            "counter": {"size": [100, 100], "layers": {"room": [0, 0, 100, 100]}, "stack": [["room", "over", []]]},
            "middle": {"size": [100, 100], "layers": {"room": [0, 0, 100, 100]}, "stack": [["room", "over", []]]},
        },
    }
    (job_dir / "room.json").write_text(json.dumps(room), encoding="utf-8")
    (job_dir / "design.json").write_text(json.dumps(d_evil), encoding="utf-8")
    (job_dir / "prices.json").write_text(json.dumps(prices), encoding="utf-8")
    (job_dir / "site" / "boxes.json").write_text(json.dumps(boxes), encoding="utf-8")

    html_path = build_page(job_dir)
    raw_html = html_path.read_text(encoding="utf-8")

    class _ScriptCollector(HTMLParser):
        def __init__(self):
            super().__init__()
            self.in_script = False
            self.scripts: list[str] = []
            self._buf: list[str] = []

        def handle_starttag(self, tag, attrs):
            if tag == "script":
                self.in_script = True
                self._buf = []

        def handle_endtag(self, tag):
            if tag == "script" and self.in_script:
                self.scripts.append("".join(self._buf))
                self.in_script = False

        def handle_data(self, data):
            if self.in_script:
                self._buf.append(data)

    parser = _ScriptCollector()
    parser.feed(raw_html)
    assert len(parser.scripts) == 1
    m = re.search(r"const\s+DATA\s*=\s*", parser.scripts[0])
    assert m is not None
    data, _ = json.JSONDecoder().raw_decode(parser.scripts[0], m.end())
    assert data["TITLE"] == evil_title

    ok, detail = _check_html_forbidden(raw_html, d_evil, prices)
    assert ok, detail
