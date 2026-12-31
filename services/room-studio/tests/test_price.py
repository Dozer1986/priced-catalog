"""Tests for price.py (hand-computed totals, rounding, smallest visit, drying days, needs, remove, fetch)."""
from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

from price import option_price, parse_kamo_rates, quote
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
