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
            if k not in taped_fields:
                o[k] = so[k]
        o["source"] = so["source"]
        for k in ("pm", "guessed"):
            o.pop(k, None)
            if so[k]:
                o[k] = copy.deepcopy(so[k])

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
            if k not in taped_fields:
                t[k] = st[k]
        t["size"] = list(st["size"])  # the solver hands taped sizes back unchanged
        t["source"] = st["source"]
        for k in ("pm", "guessed"):
            t.pop(k, None)
            if st[k]:
                t[k] = copy.deepcopy(st[k])

    merged["photos"] = copy.deepcopy(solved.cameras)

    if out_path is not None:
        p = Path(out_path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(merged, indent=2) + "\n", encoding="utf-8")

    return merged
