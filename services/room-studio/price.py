"""Pricing engine and kamo-rates fetcher for Room Studio jobs."""
from __future__ import annotations

import argparse
import datetime
import json
import math
import shutil
import subprocess
from decimal import Decimal, ROUND_CEILING, ROUND_HALF_UP
from pathlib import Path
from typing import Any, Iterable

from partslib import PARTS
from schema import CLEARANCE_IN, FIT_TOL, VALID_WORK_KINDS, selected

WORK_KINDS = tuple(sorted(VALID_WORK_KINDS))
DEFAULT_KAMO_RATES = Path.home() / "claude-sync" / "home" / "bin" / "kamo-rates"


def _is_num(x: Any) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def round_half_up(val: Decimal | float | int) -> int:
    """Round a numeric dollar amount to whole dollars using round-half-up."""
    d = val if isinstance(val, Decimal) else Decimal(str(val))
    return int(d.quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def validate_prices(prices: Any) -> dict[str, Any]:
    """Validate a job's ``prices.json`` structure and return it."""
    if not isinstance(prices, dict):
        raise ValueError("prices.json: root must be an object")
    errors: list[str] = []
    if not isinstance(prices.get("area"), str) or not prices["area"].strip():
        errors.append("prices.area: must be a non-empty string")
    if not isinstance(prices.get("read_on"), str) or not prices["read_on"].strip():
        errors.append("prices.read_on: must be a date string")
    rates = prices.get("rates")
    if not isinstance(rates, dict):
        errors.append("prices.rates: must be an object")
    else:
        for k in WORK_KINDS:
            if k not in rates or not _is_num(rates[k]) or rates[k] < 0:
                errors.append(f"prices.rates.{k}: must be a non-negative number")
    for k in ("drive", "smallest_visit", "material_fee", "sales_tax"):
        if k not in prices or not _is_num(prices[k]) or prices[k] < 0:
            errors.append(f"prices.{k}: must be a non-negative number")
    if errors:
        raise ValueError("\n".join(errors))
    return prices


def load_prices(job_dir: Path) -> dict[str, Any]:
    """Load and validate ``job_dir/prices.json``."""
    p = job_dir / "prices.json"
    if not p.exists():
        raise FileNotFoundError(f"Missing {p}; run: price.py {job_dir} fetch <area>")
    return validate_prices(json.loads(p.read_text(encoding="utf-8")))


def _parse_money(raw: str, label: str) -> float | int:
    s = raw.strip().replace(",", "")
    if not s.startswith("$"):
        raise ValueError(f"Expected dollar amount for {label}, got {raw!r}")
    num = float(s[1:])
    if not math.isfinite(num) or num < 0:
        raise ValueError(f"Invalid dollar amount for {label}: {raw!r}")
    return int(num) if num.is_integer() else num


def _parse_pct(raw: str, label: str) -> float:
    s = raw.strip()
    if not s.endswith("%"):
        raise ValueError(f"Expected percentage for {label}, got {raw!r}")
    num = float(s[:-1].strip())
    if not math.isfinite(num) or num < 0:
        raise ValueError(f"Invalid percentage for {label}: {raw!r}")
    return round(num / 100.0, 6)


def parse_kamo_rates(output: str, area: str, read_on: str | None = None) -> dict[str, Any]:
    """Parse ``kamo-rates <area>`` stdout into a ``prices.json`` dict."""
    lines = [ln.strip() for ln in output.splitlines() if ln.strip()]
    rows = [[cell.strip() for cell in ln.split("|")] for ln in lines]

    header_row = next((r for r in rows if r and r[0].startswith("Type of work, per hour")), None)
    if header_row is None:
        raise ValueError("Missing 'Type of work, per hour' header in kamo-rates output")

    # Area columns are between the first cell and "What it covers"
    try:
        end_idx = header_row.index("What it covers")
    except ValueError:
        end_idx = len(header_row)
    area_cols = header_row[1:end_idx]
    matches = [(i + 1, name) for i, name in enumerate(area_cols) if name.lower().startswith(area.lower())]
    if len(matches) != 1:
        raise ValueError(f"Area {area!r} did not uniquely match {area_cols}")
    col_idx, canonical_area = matches[0]

    def find_row(prefix: str) -> list[str]:
        for r in rows:
            if r and r[0].lower() == prefix.lower():
                return r
        raise ValueError(f"Missing row {prefix!r} in kamo-rates output")

    def cell(row: list[str], idx: int, label: str) -> str:
        if idx >= len(row) or not row[idx]:
            raise ValueError(f"Missing value for {label} in row {row[0]!r}")
        return row[idx]

    rates = {}
    for kind in WORK_KINDS:
        r = find_row(kind.capitalize())
        rates[kind] = _parse_money(cell(r, col_idx, f"rate.{kind}"), f"rate.{kind}")

    drive = _parse_money(cell(find_row("Drive, cost per trip"), col_idx, "drive"), "drive")
    smallest_visit = _parse_money(cell(find_row("Smallest visit"), 1, "smallest_visit"), "smallest_visit")
    material_fee = _parse_pct(cell(find_row("Buying materials (material fee)"), 1, "material_fee"), "material_fee")
    sales_tax = _parse_pct(cell(find_row("Sales tax on materials"), 1, "sales_tax"), "sales_tax")

    data = {
        "area": canonical_area,
        "read_on": read_on or datetime.date.today().isoformat(),
        "rates": rates,
        "drive": drive,
        "smallest_visit": smallest_visit,
        "material_fee": material_fee,
        "sales_tax": sales_tax,
    }
    return validate_prices(data)


def fetch_prices(area: str, kamo_rates_cmd: str | Path | None = None) -> dict[str, Any]:
    """Run ``kamo-rates <area>`` and return parsed ``prices.json`` data."""
    cmd = str(kamo_rates_cmd) if kamo_rates_cmd else (shutil.which("kamo-rates") or str(DEFAULT_KAMO_RATES))
    if not Path(cmd).exists():
        raise FileNotFoundError(f"kamo-rates executable not found: {cmd}")
    proc = subprocess.run([cmd, area], capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        msg = (proc.stderr or proc.stdout).strip() or f"exit code {proc.returncode}"
        raise RuntimeError(f"kamo-rates {area!r} failed: {msg}")
    return parse_kamo_rates(proc.stdout, area)


def _line_raw_cost(line: dict[str, Any], prices: dict[str, Any]) -> Decimal:
    h = Decimal(str(line.get("hours") or 0))
    m = Decimal(str(line.get("materials") or 0))
    w = line.get("work") or "skilled"
    if w not in prices["rates"]:
        raise ValueError(f"Unknown work kind {w!r}")
    rate = Decimal(str(prices["rates"][w]))
    mult = Decimal("1") + Decimal(str(prices["material_fee"])) + Decimal(str(prices["sales_tax"]))
    return h * rate + m * mult


def option_price(opt: dict[str, Any], prices: dict[str, Any]) -> int:
    """Whole-dollar price (round half up) for one option, including private lines."""
    raw = _line_raw_cost(opt, prices)
    for priv in opt.get("private") or ():
        raw += _line_raw_cost(priv, prices)
    return round_half_up(raw)


def _option_hours_dec(opt: dict[str, Any]) -> Decimal:
    total = Decimal(str(opt.get("hours") or 0))
    for priv in opt.get("private") or ():
        total += Decimal(str(priv.get("hours") or 0))
    return total


def _option_days_dec(opt: dict[str, Any]) -> Decimal:
    hours = _option_hours_dec(opt)
    if hours <= 0:
        return Decimal("0")
    quarters = (hours / Decimal("2")).quantize(Decimal("1"), rounding=ROUND_HALF_UP)
    return max(Decimal("1"), quarters) / Decimal("4")


def option_days(opt: dict[str, Any]) -> float:
    """Working days for one option (including private hours), rounded to nearest 0.25 (min 0.25 if > 0)."""
    return float(_option_days_dec(opt))


def option_walls(opt: dict[str, Any]) -> set[str]:
    """Wall IDs that an option's parts or finish depend on."""
    walls = {p["wall"] for p in (opt.get("parts") or ()) if isinstance(p, dict) and "wall" in p}
    fin = opt.get("finish")
    if isinstance(fin, dict) and "wall" in fin:
        walls.add(fin["wall"])
    return walls


def _intervals_overlap(a0: float, a1: float, b0: float, b1: float) -> bool:
    return min(a1, b1) - max(a0, b0) > -FIT_TOL


def _opening_taped(op: dict[str, Any]) -> bool:
    if op.get("source") == "taped":
        return True
    taped = set(op.get("taped") or ())
    return all(
        k in taped or (k == "z" and float(op.get("z", 0)) == 0.0)
        for k in ("at", "width", "height", "z")
    )


def _opening_z_taped(op: dict[str, Any]) -> bool:
    if op.get("source") == "taped":
        return True
    taped = set(op.get("taped") or ())
    return ("height" in taped) and ("z" in taped or float(op.get("z", 0)) == 0.0)


def _thing_taped(th: dict[str, Any]) -> bool:
    if th.get("source") == "taped":
        return True
    taped = set(th.get("taped") or ())
    return all(
        k in taped
        or (k in ("w", "d", "h") and "size" in taped)
        or (k == "z" and float(th.get("z", 0)) == 0.0)
        for k in ("at", "z", "w", "d", "h")
    )


def _thing_z_taped(th: dict[str, Any]) -> bool:
    if th.get("source") == "taped":
        return True
    taped = set(th.get("taped") or ())
    return ("h" in taped or "size" in taped) and ("z" in taped or float(th.get("z", 0)) == 0.0)


def _adjacent_untaped(
    wi: int,
    walls_list: list[dict[str, Any]],
    untaped_walls: set[str],
    openings_by_wall: dict[str, list[dict[str, Any]]],
    things_by_wall: dict[str, list[dict[str, Any]]],
    pu0: float,
    pu1: float,
    poff: float,
    pd: float,
) -> bool:
    n = len(walls_list)
    if n < 2:
        return False
    w_len = float((walls_list[wi].get("length") or {}).get("value") or 0)
    reach = poff + pd + CLEARANCE_IN
    adj = (
        (walls_list[(wi - 1) % n], pu0 < CLEARANCE_IN, pu0, True),
        (walls_list[(wi + 1) % n], pu1 > w_len - CLEARANCE_IN, w_len - pu1, False),
    )
    for aw, near_corner, dist_to_aw, at_end in adj:
        if not near_corner and poff <= 0:
            continue
        aw_id = aw["id"]
        if aw_id in untaped_walls:
            return True
        aw_len = float((aw.get("length") or {}).get("value") or 0)
        lo, hi = (aw_len - reach, aw_len) if at_end else (0.0, reach)
        if near_corner:
            for op in openings_by_wall.get(aw_id, ()):
                if not _opening_taped(op):
                    ou0 = float(op["at"])
                    ou1 = ou0 + float(op["width"])
                    if op.get("source") == "guessed" or _intervals_overlap(lo, hi, ou0, ou1):
                        return True
        for th in things_by_wall.get(aw_id, ()):
            if not _thing_taped(th):
                tsize = th.get("size") or PARTS[th["part"]].default_size
                tu0 = float(th["at"])
                tu1 = tu0 + float(tsize[0])
                th_reach = float(th.get("off", 0.0)) + float(tsize[1]) + CLEARANCE_IN
                if th.get("source") == "guessed" or (
                    (near_corner or dist_to_aw < th_reach) and _intervals_overlap(lo, hi, tu0, tu1)
                ):
                    return True
    return False


def _option_needs_untaped(
    opt: dict[str, Any],
    walls_list: list[dict[str, Any]],
    wall_index: dict[str, int],
    untaped_walls: set[str],
    ceiling_val: float,
    ceiling_taped: bool,
    openings_by_wall: dict[str, list[dict[str, Any]]],
    things_by_wall: dict[str, list[dict[str, Any]]],
) -> bool:
    if option_walls(opt) & untaped_walls:
        return True

    fin = opt.get("finish")
    if isinstance(fin, dict) and "wall" in fin:
        wid = fin["wall"]
        z0, z1 = float(fin["from"]), float(fin["to"])
        if not ceiling_taped and z1 >= ceiling_val - CLEARANCE_IN:
            return True
        for op in openings_by_wall.get(wid, ()):
            if not _opening_taped(op):
                oz0 = float(op.get("z", 0))
                oz1 = oz0 + float(op["height"])
                if op.get("source") == "guessed" or not _opening_z_taped(op) or _intervals_overlap(z0, z1, oz0, oz1):
                    return True
        for th in things_by_wall.get(wid, ()):
            if not _thing_taped(th):
                tz0 = float(th.get("z", 0))
                th_h = float((th.get("size") or PARTS[th["part"]].default_size)[2])
                if th.get("source") == "guessed" or not _thing_z_taped(th) or _intervals_overlap(z0, z1, tz0, tz0 + th_h):
                    return True

    for p in opt.get("parts") or ():
        if not isinstance(p, dict):
            continue
        wid = p["wall"]
        spec = PARTS[p["part"]]
        pw, pd, ph = (float(x) for x in p.get("size", spec.default_size))
        pu0, pu1 = float(p["at"]), float(p["at"]) + pw
        poff = float(p.get("off", 0.0))
        pz1 = float(p["z"]) + ph
        if not ceiling_taped and (spec.ceiling_mounted or pz1 >= ceiling_val - CLEARANCE_IN):
            return True
        for op in openings_by_wall.get(wid, ()):
            if not _opening_taped(op):
                ou0 = float(op["at"])
                ou1 = ou0 + float(op["width"])
                if op.get("source") == "guessed" or _intervals_overlap(pu0 - CLEARANCE_IN, pu1 + CLEARANCE_IN, ou0, ou1):
                    return True
        for th in things_by_wall.get(wid, ()):
            if not _thing_taped(th):
                tw = float((th.get("size") or PARTS[th["part"]].default_size)[0])
                tu0 = float(th["at"])
                tu1 = tu0 + tw
                if th.get("source") == "guessed" or _intervals_overlap(pu0 - CLEARANCE_IN, pu1 + CLEARANCE_IN, tu0, tu1):
                    return True
        wi = wall_index.get(wid)
        if wi is not None and _adjacent_untaped(
            wi, walls_list, untaped_walls, openings_by_wall, things_by_wall, pu0, pu1, poff, pd
        ):
            return True

    return False


def untaped_options(room: dict[str, Any], design: dict[str, Any]) -> set[str]:
    """Option IDs that depend on any room measurement whose source is not ``taped``."""
    ceiling_obj = room.get("ceiling") or {}
    ceiling_val = float(ceiling_obj.get("value") or 0)
    ceiling_taped = ceiling_obj.get("source") == "taped"
    walls_list = room.get("walls", [])
    wall_index = {w["id"]: i for i, w in enumerate(walls_list)}
    untaped_walls = {
        w["id"]
        for w in walls_list
        if (w.get("length") or {}).get("source") != "taped"
    }
    openings_by_wall: dict[str, list[dict[str, Any]]] = {}
    for op in room.get("openings", []):
        openings_by_wall.setdefault(op["wall"], []).append(op)
    things_by_wall: dict[str, list[dict[str, Any]]] = {}
    for th in room.get("things", []):
        things_by_wall.setdefault(th["wall"], []).append(th)

    return {
        opt["id"]
        for opt in design.get("options", [])
        if _option_needs_untaped(
            opt, walls_list, wall_index, untaped_walls, ceiling_val, ceiling_taped, openings_by_wall, things_by_wall
        )
    }


def is_final_price(room: dict[str, Any], design: dict[str, Any], ids: Iterable[str]) -> bool:
    """True iff every measurement that any chosen active option depends on is ``taped``."""
    active = selected(design, ids)
    return not (active & untaped_options(room, design))


def quote(design: dict[str, Any], prices: dict[str, Any], ids: Iterable[str]) -> dict[str, Any]:
    """Compute option prices, working days, travel, and total for selected ``ids``."""
    active = selected(design, ids)
    if not active:
        return {
            "selected": [],
            "items": [],
            "drying_days": 0,
            "work_days": 0,
            "days": 0,
            "subtotal": 0,
            "travel": 0,
            "min_adjustment": 0,
            "total": 0,
        }

    items: list[dict[str, Any]] = []
    total_work_days = Decimal("0")
    max_dry = 0
    selected_ids: list[str] = []

    for opt in design.get("options", []):
        oid = opt["id"]
        if oid not in active:
            continue
        selected_ids.append(oid)
        total_work_days += _option_days_dec(opt)
        max_dry = max(max_dry, int(opt.get("drying_days") or 0))
        items.append({
            "id": oid,
            "name": opt["name"],
            "text": opt.get("text", ""),
            "price": option_price(opt, prices),
            "drying_days": int(opt.get("drying_days") or 0),
        })

    work_days = int(total_work_days.to_integral_value(rounding=ROUND_CEILING))
    days = work_days + max_dry
    travel = round_half_up(Decimal(days) * Decimal(str(prices["drive"])))
    subtotal = sum(item["price"] for item in items)
    raw_total = subtotal + travel
    min_visit = round_half_up(Decimal(str(prices["smallest_visit"])))
    total = max(min_visit, raw_total)
    return {
        "selected": selected_ids,
        "items": items,
        "drying_days": max_dry,
        "work_days": work_days,
        "days": days,
        "subtotal": subtotal,
        "travel": travel,
        "min_adjustment": total - raw_total,
        "total": total,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Room Studio pricing and kamo-rates fetcher.")
    parser.add_argument("job", help="Path to job directory")
    parser.add_argument("rest", nargs="*", help="'fetch <area>' or option IDs to quote")
    args = parser.parse_args(argv)

    job_dir = Path(args.job)
    if args.rest[:1] == ["fetch"]:
        if len(args.rest) != 2:
            parser.error("Usage: price.py <job> fetch <area>")
        data = fetch_prices(args.rest[1])
        out = job_dir / "prices.json"
        out.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
        print(f"Wrote {out} ({data['area']}, read_on={data['read_on']})")
        return 0

    prices = load_prices(job_dir)
    design = json.loads((job_dir / "design.json").read_text(encoding="utf-8"))
    if args.rest:
        q = quote(design, prices, args.rest)
        print(f"Total: ${q['total']:,}  ({q['days']} days, travel ${q['travel']:,})")
        for item in q["items"]:
            print(f"  {item['name']}: ${item['price']:,}")
        return 0

    for look in design.get("looks", []):
        q = quote(design, prices, look["options"])
        print(f"{look['name']:24s} ${q['total']:,}  ({q['days']} days)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
