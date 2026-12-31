"""Tests for wall frame geometry across rectangular and angled closed polygons."""
from __future__ import annotations

import json
import math
from pathlib import Path

from schema import compute_walls, point_in_polygon, validate_room

EXAMPLE_DIR = Path(__file__).resolve().parent.parent / "example"


def _check_right_handed_wall_frames(walls):
    poly = [w.start for w in walls]
    for w in walls:
        ux, uy = w.u
        vx, vy = w.v
        # Unit length & orthogonal
        assert math.isclose(math.hypot(ux, uy), 1.0, abs_tol=1e-9)
        assert math.isclose(math.hypot(vx, vy), 1.0, abs_tol=1e-9)
        assert math.isclose(ux * vx + uy * vy, 0.0, abs_tol=1e-9)
        # Right-handed: u x v == +z (det = +1)
        assert math.isclose(ux * vy - uy * vx, 1.0, abs_tol=1e-9)
        # End point matches start + length * u
        assert math.isclose(w.end[0], w.start[0] + w.length * ux, abs_tol=1e-6)
        assert math.isclose(w.end[1], w.start[1] + w.length * uy, abs_tol=1e-6)
        # Midpoint slightly inside along +v is inside the polygon; -v is outside
        in_x, in_y, _ = w.to_world(w.length * 0.5, 1.0, 0.0)
        out_x, out_y, _ = w.to_world(w.length * 0.5, -1.0, 0.0)
        assert point_in_polygon(in_x, in_y, poly), f"wall {w.id} +v not inside room"
        assert not point_in_polygon(out_x, out_y, poly), f"wall {w.id} -v should be outside room"
        # Round-trip world_to_local
        lu, lv, lz = w.world_to_local(in_x, in_y, 12.5)
        assert math.isclose(lu, w.length * 0.5, abs_tol=1e-6)
        assert math.isclose(lv, 1.0, abs_tol=1e-6)
        assert math.isclose(lz, 12.5, abs_tol=1e-6)


def test_example_wall_frames():
    room = json.loads((EXAMPLE_DIR / "room.json").read_text(encoding="utf-8"))
    walls = validate_room(room)
    _check_right_handed_wall_frames(walls)


def test_angled_pentagon_wall_frames():
    # House-shaped closed pentagon: 100 along +x, 60 up, two 45-deg roof walls (50*sqrt(2)), 60 down
    diag = 50.0 * math.sqrt(2.0)
    walls_data = [
        {"id": "w0", "name": "Bottom", "length": {"value": 100.0, "source": "taped"}, "turn": 90},
        {"id": "w1", "name": "Right", "length": {"value": 60.0, "source": "taped"}, "turn": 45},
        {"id": "w2", "name": "SlopeR", "length": {"value": diag, "source": "taped"}, "turn": 90},
        {"id": "w3", "name": "SlopeL", "length": {"value": diag, "source": "taped"}, "turn": 45},
        {"id": "w4", "name": "Left", "length": {"value": 60.0, "source": "taped"}, "turn": 90},
    ]
    walls, errs = compute_walls(walls_data)
    assert errs == []
    _check_right_handed_wall_frames(walls)


def test_l_shaped_non_convex_wall_frames():
    walls_data = [
        {"id": "w0", "name": "S", "length": {"value": 120.0, "source": "taped"}, "turn": 90},
        {"id": "w1", "name": "E1", "length": {"value": 60.0, "source": "taped"}, "turn": 90},
        {"id": "w2", "name": "N1", "length": {"value": 60.0, "source": "taped"}, "turn": -90},
        {"id": "w3", "name": "E2", "length": {"value": 60.0, "source": "taped"}, "turn": 90},
        {"id": "w4", "name": "N2", "length": {"value": 60.0, "source": "taped"}, "turn": 90},
        {"id": "w5", "name": "W", "length": {"value": 120.0, "source": "taped"}, "turn": 90},
    ]
    walls, errs = compute_walls(walls_data)
    assert errs == []
    _check_right_handed_wall_frames(walls)
