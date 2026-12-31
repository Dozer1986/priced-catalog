"""Merge solved values, pm uncertainties, and cameras into room.json in spec format."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

from .solve import SolveResult


def _is_taped(val: Any) -> bool:
    return isinstance(val, dict) and val.get("source") == "taped"


def merge_room(
    base_room: dict[str, Any],
    solved: SolveResult,
    out_path: str | Path | None = None,
) -> dict[str, Any]:
    """Merge SolveResult into base_room, preserving all taped values unchanged."""
    merged = copy.deepcopy(base_room)

    # Ceiling
    if not _is_taped(merged.get("ceiling")):
        merged["ceiling"] = copy.deepcopy(solved.ceiling)

    # Walls
    solved_walls = {w["id"]: w for w in solved.walls}
    for w in merged.get("walls", []):
        if not _is_taped(w.get("length")):
            sw = solved_walls[w["id"]]
            w["length"] = copy.deepcopy(sw["length"])

    # Openings
    solved_ops = {o["id"]: o for o in solved.openings}
    for o in merged.get("openings", []):
        if o.get("source") == "taped":
            continue
        so = solved_ops.get(o["id"])
        if so is None:
            continue
        taped_fields = set(o.get("taped", []))
        for k in ("at", "width", "height", "z"):
            if k in taped_fields or _is_taped(o.get(k)):
                if isinstance(o.get(k), dict):
                    o[k] = float(o[k]["value"])
            else:
                o[k] = so[k]
        o["source"] = so["source"]
        if so["pm"]:
            o["pm"] = copy.deepcopy(so["pm"])
        o.pop("taped", None)

    # Things
    solved_things = {t["id"]: t for t in solved.things}
    for t in merged.get("things", []):
        if t.get("source") == "taped":
            continue
        st = solved_things.get(t["id"])
        if st is None:
            continue
        taped_fields = set(t.get("taped", []))
        for k in ("at", "z"):
            if k in taped_fields or _is_taped(t.get(k)):
                if isinstance(t.get(k), dict):
                    t[k] = float(t[k]["value"])
            else:
                t[k] = st[k]
        orig_sz = t.get("size")
        new_sz = list(st["size"])
        if isinstance(orig_sz, list) and len(orig_sz) == 3:
            for idx_s, sk in enumerate(("w", "d", "h")):
                if sk in taped_fields or "size" in taped_fields or _is_taped(orig_sz[idx_s]):
                    new_sz[idx_s] = float(orig_sz[idx_s]["value"] if isinstance(orig_sz[idx_s], dict) else orig_sz[idx_s])
        t["size"] = new_sz
        t["source"] = st["source"]
        if st["pm"]:
            t["pm"] = copy.deepcopy(st["pm"])
        t.pop("taped", None)

    merged["photos"] = copy.deepcopy(solved.cameras)

    if out_path is not None:
        p = Path(out_path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(merged, indent=2) + "\n", encoding="utf-8")

    return merged
