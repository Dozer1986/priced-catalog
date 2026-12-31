"""Tests for recursive CSS selectors generated from option ``needs``."""
from __future__ import annotations

import itertools
import json
from pathlib import Path

from build_page import build_effective_helpers
from schema import selected, split_removable
from tests.test_expr import _eval_css_like

EXAMPLE_DIR = Path(__file__).resolve().parent.parent / "example"


def test_recursive_css_matches_selected_for_chained_not_and_remove():
    room = json.loads((EXAMPLE_DIR / "room.json").read_text(encoding="utf-8"))
    design = {
        "version": 1,
        "title": "Test",
        "options": [
            {"id": "c", "name": "C"},
            {"id": "b", "name": "B", "needs": "c"},
            {"id": "a", "name": "A", "needs": "b"},
            {"id": "x", "name": "X", "needs": "not a"},
            {"id": "sink_out", "name": "Sink out", "remove": ["sink"], "needs": "c"},
            {"id": "cab", "name": "Cabinet", "needs": "sink_out"},
        ],
    }
    full, _ = split_removable(design, room)
    _, effective_css, needs_css = build_effective_helpers(full)

    user_ids = [o["id"] for o in design["options"]]
    for bits in itertools.product((False, True), repeat=len(user_ids)):
        picked = {uid for uid, on in zip(user_ids, bits) if on}
        expected = selected(full, [*picked, "keep_sink"])
        for opt in full["options"]:
            oid = opt["id"]
            assert _eval_css_like(effective_css(oid), picked) is (oid in expected), (oid, picked)

    # Specifically: if `a` and `b` are checked WITHOUT `c`, `a` is off so `x` (needs: not a) IS on
    # and `keep_sink` (needs: not sink_out) IS on even if `sink_out` and `cab` are checked without `c`
    tricky = {"a", "b", "x", "sink_out", "cab"}
    assert _eval_css_like(effective_css("x"), tricky) is True
    assert _eval_css_like(effective_css("a"), tricky) is False
    assert _eval_css_like(effective_css("keep_sink"), tricky) is True
    assert _eval_css_like(effective_css("cab"), tricky) is False
    assert _eval_css_like(needs_css("a"), {"b"}) is False
    assert _eval_css_like(needs_css("a"), {"b", "c"}) is True
