"""Schema validation, wall geometry, expression evaluator, and selection logic."""
from __future__ import annotations

import ast
import itertools
import keyword
import math
import re
from dataclasses import dataclass
from functools import lru_cache
from typing import Any, Iterable, Sequence

from partslib import FINISHES, PARTS

VALID_SOURCES = frozenset({"taped", "fitted", "guessed"})
VALID_WORK_KINDS = frozenset({"basic", "skilled", "specialty"})
VALID_OPENING_KINDS = frozenset({"door", "window", "opening", "pass_through"})
VALID_OPENING_TAPED = frozenset({"at", "width", "height", "z"})
VALID_THING_TAPED = frozenset({"at", "z", "w", "d", "h", "size", "off"})
HEX_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")
CLEARANCE_IN = 10.0
WALK_CLEARANCE_IN = 9.0
WALK_HEIGHT_IN = 65.0
WALK_FRAMES = 27
WALK_FPS = 15
MAX_CLOSURE_GAP_IN = 2.0  # real rooms are a little out of square; more than this is a typing error
ANGLE_TOL = 0.5
SIZE_TOL = 1e-3
FIT_TOL = 0.5  # fitted numbers are this rough: a smaller overlap or overhang is no error


class ValidationError(ValueError):
    """Raised when room.json or design.json fails schema or geometry checks."""

    def __init__(self, errors: list[str]):
        self.errors = list(errors)
        super().__init__("\n".join(self.errors))


@dataclass(frozen=True)
class WallGeom:
    """2D geometry and right-handed (u, v) frame for a room wall."""

    index: int
    id: str
    name: str
    length: float
    turn: float
    start: tuple[float, float]
    end: tuple[float, float]
    u: tuple[float, float]  # unit vector along wall (start -> end)
    v: tuple[float, float]  # unit inward normal (-u_y, u_x), room on the left

    def to_world(self, at: float, depth: float, z: float = 0.0) -> tuple[float, float, float]:
        return (
            self.start[0] + self.u[0] * at + self.v[0] * depth,
            self.start[1] + self.u[1] * at + self.v[1] * depth,
            float(z),
        )

    def world_to_local(self, x: float, y: float, z: float = 0.0) -> tuple[float, float, float]:
        dx = x - self.start[0]
        dy = y - self.start[1]
        return (
            dx * self.u[0] + dy * self.u[1],
            dx * self.v[0] + dy * self.v[1],
            float(z),
        )


# ---- Expression evaluator (Python / CSS from one AST)

_BIN_NODE_TYPES = (ast.Expression, ast.BoolOp, ast.UnaryOp, ast.Name, ast.And, ast.Or, ast.Not, ast.Load)


def parse_expr(expr: str) -> ast.Expression:
    """Parse and validate a boolean option expression (and, or, not, parentheses)."""
    if not isinstance(expr, str) or not expr.strip():
        raise ValueError("expression must be a non-empty string")
    try:
        tree = ast.parse(expr, mode="eval")
    except SyntaxError as exc:
        raise ValueError(f"invalid syntax in expression {expr!r}: {exc.msg}") from exc
    for node in ast.walk(tree):
        if not isinstance(node, _BIN_NODE_TYPES):
            raise ValueError(f"unsupported construct {type(node).__name__} in expression {expr!r}")
    return tree


def _eval_ast(node: ast.AST, atom, and_fn, or_fn, not_fn):
    if isinstance(node, ast.Expression):
        return _eval_ast(node.body, atom, and_fn, or_fn, not_fn)
    if isinstance(node, ast.Name):
        return atom(node.id)
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
        return not_fn(_eval_ast(node.operand, atom, and_fn, or_fn, not_fn))
    if isinstance(node, ast.BoolOp):
        vals = [_eval_ast(v, atom, and_fn, or_fn, not_fn) for v in node.values]
        return and_fn(vals) if isinstance(node.op, ast.And) else or_fn(vals)
    raise ValueError(f"Unsupported AST node: {type(node).__name__}")


def expr_vars(expr: str) -> set[str]:
    """Return option IDs referenced by ``expr``."""
    tree = parse_expr(expr)
    return {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)}


def eval_expr(expr: str, on: Iterable[str]) -> bool:
    """Evaluate ``expr`` against active option IDs ``on``."""
    on_set = set(on)
    return bool(_eval_ast(parse_expr(expr), lambda i: i in on_set, all, any, lambda x: not x))


def to_css(expr: str) -> str:
    """Convert ``expr`` into a CSS selector over ``#<id>:checked``."""
    return _eval_ast(
        parse_expr(expr),
        lambda i: f":has(#{i}:checked)",
        "".join,
        lambda xs: f":is({','.join(xs)})",
        lambda x: f":not({x})",
    )


# ---- 2D / 3D geometry helpers

def _segments_intersect(a: tuple[float, float], b: tuple[float, float],
                        c: tuple[float, float], d: tuple[float, float]) -> bool:
    def orient(p, q, r):
        return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])

    def on_seg(p, q, r):
        return (min(p[0], r[0]) - 1e-9 <= q[0] <= max(p[0], r[0]) + 1e-9 and
                min(p[1], r[1]) - 1e-9 <= q[1] <= max(p[1], r[1]) + 1e-9)

    o1, o2, o3, o4 = orient(a, b, c), orient(a, b, d), orient(c, d, a), orient(c, d, b)
    if (o1 > 1e-9 and o2 < -1e-9 or o1 < -1e-9 and o2 > 1e-9) and (
        o3 > 1e-9 and o4 < -1e-9 or o3 < -1e-9 and o4 > 1e-9
    ):
        return True
    if abs(o1) <= 1e-9 and on_seg(a, c, b):
        return True
    if abs(o2) <= 1e-9 and on_seg(a, d, b):
        return True
    if abs(o3) <= 1e-9 and on_seg(c, a, d):
        return True
    if abs(o4) <= 1e-9 and on_seg(c, b, d):
        return True
    return False


def point_in_polygon(x: float, y: float, poly: Sequence[tuple[float, float]]) -> bool:
    """Ray-casting point-in-polygon check (strictly inside/outside)."""
    inside = False
    n = len(poly)
    for i in range(n):
        x1, y1 = poly[i]
        x2, y2 = poly[(i + 1) % n]
        if ((y1 > y) != (y2 > y)) and (x < (x2 - x1) * (y - y1) / (y2 - y1) + x1):
            inside = not inside
    return inside


def dist_point_to_segment(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    dx, dy = bx - ax, by - ay
    L2 = dx * dx + dy * dy
    if L2 <= 1e-12:
        return math.hypot(px - ax, py - ay)
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / L2))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def dist_point_to_aabb(pt: tuple[float, float, float],
                       bmin: tuple[float, float, float],
                       bmax: tuple[float, float, float]) -> float:
    dx = max(bmin[0] - pt[0], 0.0, pt[0] - bmax[0])
    dy = max(bmin[1] - pt[1], 0.0, pt[1] - bmax[1])
    dz = max(bmin[2] - pt[2], 0.0, pt[2] - bmax[2])
    return math.sqrt(dx * dx + dy * dy + dz * dz)


def place_wall_corners(
    lengths: Sequence[float],
    dirs: Sequence[tuple[float, float]],
) -> tuple[list[tuple[float, float]], float]:
    """Compute 2D floor corners starting at (0, 0), spreading any closure gap across corners."""
    n = len(lengths)
    corners: list[tuple[float, float]] = [(0.0, 0.0)]
    for i in range(1, n):
        px, py = corners[i - 1]
        lx = float(lengths[i - 1])
        ux, uy = float(dirs[i - 1][0]), float(dirs[i - 1][1])
        corners.append((px + lx * ux, py + lx * uy))
    end_x = corners[-1][0] + float(lengths[-1]) * float(dirs[-1][0])
    end_y = corners[-1][1] + float(lengths[-1]) * float(dirs[-1][1])
    gap = math.hypot(end_x, end_y)
    if gap > 1e-6 and n > 1:
        corners = [
            (cx - (i / n) * end_x, cy - (i / n) * end_y) if i > 0 else (0.0, 0.0)
            for i, (cx, cy) in enumerate(corners)
        ]
    return corners, gap


def compute_walls(walls_data: Any) -> tuple[list[WallGeom], list[str]]:
    """Convert room ``walls`` list into ``WallGeom`` objects and return (walls, errors)."""
    errors: list[str] = []
    if not isinstance(walls_data, list) or len(walls_data) < 3:
        return [], ["walls: must be a list of at least 3 walls"]

    seen_ids: set[str] = set()
    ang = 0.0
    turn_sum = 0.0
    wids: list[str] = []
    names: list[str] = []
    lengths: list[float] = []
    turns: list[float] = []
    dirs: list[tuple[float, float]] = []

    for i, w in enumerate(walls_data):
        prefix = f"walls[{i}]"
        if not isinstance(w, dict):
            errors.append(f"{prefix}: must be an object")
            continue
        wid = _check_id(w.get("id"), f"{prefix}.id", seen_ids, errors, f"wall_{i}")

        name = w.get("name", wid)
        if not isinstance(name, str):
            errors.append(f"{prefix}.name: must be a string")
            name = str(wid)

        length_obj = w.get("length")
        length = _read_measured(length_obj, f"{prefix}.length", errors, positive=True)
        turn = w.get("turn")
        if not isinstance(turn, (int, float)) or isinstance(turn, bool) or abs(turn) >= 180 or turn == 0:
            errors.append(f"{prefix}.turn: must be a non-zero number in (-180, 180)")
            turn = 90.0

        if length is None:
            length = 1.0

        wids.append(wid)
        names.append(name)
        lengths.append(float(length))
        turns.append(float(turn))
        dirs.append((math.cos(ang), math.sin(ang)))
        ang += math.radians(turn)
        turn_sum += float(turn)

    if errors:
        return [], errors

    corners, gap = place_wall_corners(lengths, dirs)
    if gap > MAX_CLOSURE_GAP_IN:
        errors.append(
            f"walls: polygon does not close (end gap is {gap:.3f}\", max {MAX_CLOSURE_GAP_IN:.1f}\")"
        )
    if abs(turn_sum - 360.0) > ANGLE_TOL:
        errors.append(f"walls: turns sum to {turn_sum:.2f} deg, expected +360 deg counter-clockwise")

    n = len(lengths)
    geoms: list[WallGeom] = []
    for i in range(n):
        start = corners[i]
        end = corners[(i + 1) % n]
        dx, dy = end[0] - start[0], end[1] - start[1]
        seg_len = math.hypot(dx, dy)
        if seg_len <= 1e-6:
            errors.append(f"walls[{i}]: zero-length wall after corner placement")
            ux, uy = dirs[i]
            seg_len = lengths[i]
        else:
            ux, uy = dx / seg_len, dy / seg_len
        vx, vy = -uy, ux
        geoms.append(
            WallGeom(
                index=i,
                id=wids[i],
                name=names[i],
                length=seg_len,
                turn=turns[i],
                start=start,
                end=end,
                u=(ux, uy),
                v=(vx, vy),
            )
        )

    poly = [g.start for g in geoms]
    area2 = sum(
        poly[i][0] * poly[(i + 1) % len(poly)][1] - poly[(i + 1) % len(poly)][0] * poly[i][1]
        for i in range(len(poly))
    )
    if area2 <= 0:
        errors.append("walls: polygon must wind counter-clockwise with positive area")

    for i in range(n):
        for j in range(i + 2, n):
            if i == 0 and j == n - 1:
                continue
            if _segments_intersect(geoms[i].start, geoms[i].end, geoms[j].start, geoms[j].end):
                errors.append(f"walls: wall {geoms[i].id!r} intersects wall {geoms[j].id!r}")

    return geoms, errors


def _is_num(x: Any) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def _read_measured(val: Any, field: str, errors: list[str], *, positive: bool = False) -> float | None:
    if not isinstance(val, dict):
        errors.append(f"{field}: must be an object with 'value' and 'source'")
        return None
    v = val.get("value")
    s = val.get("source")
    if not _is_num(v) or (positive and v <= 0) or (not positive and v < 0):
        errors.append(f"{field}.value: must be a {'positive ' if positive else 'non-negative '}number")
        v = None
    if s not in VALID_SOURCES:
        errors.append(f"{field}.source: must be one of {sorted(VALID_SOURCES)}, got {s!r}")
    return float(v) if v is not None else None


def _check_id(
    val: Any,
    field: str,
    seen: set[str],
    errors: list[str],
    fallback: str,
    extra_seen: set[str] | None = None,
) -> str:
    if not isinstance(val, str) or not ID_RE.match(val):
        errors.append(f"{field}: must match [A-Za-z0-9_-]+, got {val!r}")
        return fallback
    if val in seen or (extra_seen is not None and val in extra_seen):
        errors.append(f"{field}: duplicate id {val!r}")
    seen.add(val)
    return val


def _check_source(obj: dict[str, Any], field: str, errors: list[str]) -> None:
    if "source" in obj and obj["source"] not in VALID_SOURCES:
        errors.append(f"{field}.source: must be one of {sorted(VALID_SOURCES)}, got {obj['source']!r}")


def _check_taped(obj: dict[str, Any], valid_keys: frozenset[str], field: str, errors: list[str]) -> None:
    if "taped" not in obj:
        return
    taped = obj["taped"]
    if not isinstance(taped, list) or not all(isinstance(k, str) and k in valid_keys for k in taped):
        errors.append(f"{field}.taped: must be a list of {sorted(valid_keys)}")


def _rects_overlap_2d(a0: float, a1: float, az0: float, az1: float,
                      b0: float, b1: float, bz0: float, bz1: float) -> bool:
    return (min(a1, b1) - max(a0, b0) > FIT_TOL) and (min(az1, bz1) - max(az0, bz0) > FIT_TOL)


def _clash(wall_a: WallGeom, a: tuple[float, ...], solid_a: bool,
           wall_b: WallGeom, b: tuple[float, ...], solid_b: bool) -> bool:
    """True when two wall-mounted boxes (u0, u1, v0, v1, z0, z1) run into each other, also around a corner.

    An outlet plate may sit behind furniture, but not on another plate.
    """
    if solid_a != solid_b:
        return False
    tol = FIT_TOL if solid_a else 1e-4
    if min(a[5], b[5]) - max(a[4], b[4]) <= tol:
        return False
    pts = [[w.to_world(u, v)[:2] for u in c[:2] for v in c[2:4]] for w, c in ((wall_a, a), (wall_b, b))]
    for ax, ay in (wall_a.u, wall_a.v, wall_b.u, wall_b.v):
        pa, pb = ([x * ax + y * ay for x, y in p] for p in pts)
        if min(max(pa), max(pb)) - max(min(pa), min(pb)) <= tol:
            return False
    return True


def _validate_part_placement(
    item: dict[str, Any],
    field: str,
    walls_by_id: dict[str, WallGeom],
    ceiling: float,
    openings_by_wall: dict[str, list[tuple[str, float, float, float, float]]],
    errors: list[str],
) -> tuple[str, str, tuple[float, float, float, float, float, float], bool] | None:
    """Validate a wall-mounted part entry; returns (wall_id, part_name, local_box, solid) if valid."""
    pname = item.get("part")
    if not isinstance(pname, str) or pname not in PARTS:
        errors.append(f"{field}.part: unknown part {pname!r}")
        return None
    spec = PARTS[pname]
    if spec.ceiling_mounted:
        errors.append(f"{field}.part: ceiling-mounted part {pname!r} must be in lights, not wall things")
        return None

    wid = item.get("wall")
    if not isinstance(wid, str) or wid not in walls_by_id:
        errors.append(f"{field}.wall: unknown wall {wid!r}")
        return None
    wall = walls_by_id[wid]

    at = item.get("at")
    z = item.get("z")
    if not _is_num(at):
        errors.append(f"{field}.at: must be a number")
        return None
    if not _is_num(z):
        errors.append(f"{field}.z: must be a number")
        return None

    off = item.get("off", 0)  # from the wall to the thing's back: a table or a stool stands free
    if not _is_num(off) or off < 0:
        errors.append(f"{field}.off: must be a non-negative number")
        return None

    size_raw = item.get("size", spec.default_size)
    if not isinstance(size_raw, (list, tuple)) or len(size_raw) != 3 or not all(_is_num(x) and x > 0 for x in size_raw):
        errors.append(f"{field}.size: must be [W, D, H] of positive numbers")
        return None
    w, d, h = float(size_raw[0]), float(size_raw[1]), float(size_raw[2])

    for idx, axis in enumerate(("width", "depth", "height")):
        if not spec.resizable[idx] and abs((w, d, h)[idx] - spec.default_size[idx]) > SIZE_TOL:
            errors.append(
                f"{field}.size[{idx}]: part {pname!r} does not allow changing {axis} "
                f"(expected {spec.default_size[idx]}, got {(w, d, h)[idx]})"
            )

    if "color" in item and (not isinstance(item["color"], str) or not HEX_RE.match(item["color"])):
        errors.append(f"{field}.color: must be a #rrggbb hex color")
    if "doors" in item:
        dv = item["doors"]
        if not isinstance(dv, int) or isinstance(dv, bool) or dv not in (1, 2):
            errors.append(f"{field}.doors: must be 1 or 2")
    if "drawers" in item:
        drv = item["drawers"]
        if not isinstance(drv, int) or isinstance(drv, bool) or drv < 1:
            errors.append(f"{field}.drawers: must be a positive integer")
    for bk in ("brackets", "open", "back"):
        if bk in item and not isinstance(item[bk], bool):
            errors.append(f"{field}.{bk}: must be a boolean")
    if "round" in item and (not _is_num(item["round"]) or item["round"] < 0):
        errors.append(f"{field}.round: must be a non-negative number")
    if "hand" in item and item["hand"] not in ("l", "r"):
        errors.append(f"{field}.hand: must be 'l' or 'r'")

    if at < -FIT_TOL or at + w > wall.length + FIT_TOL:
        errors.append(
            f"{field}: does not fit on wall {wid!r} (at={at}..{at + w}, wall length={wall.length})"
        )
    if z < -FIT_TOL or z + h > ceiling + FIT_TOL:
        errors.append(
            f"{field}: does not fit vertically (z={z}..{z + h}, ceiling={ceiling})"
        )

    in_u, in_v = min(2 * FIT_TOL, w / 2), min(2 * FIT_TOL, d / 2)
    poly = [g.start for g in walls_by_id.values()]
    if not all(point_in_polygon(*wall.to_world(u, v)[:2], poly)
               for u in (at + in_u, at + w - in_u) for v in (off + in_v, off + d - in_v)):
        errors.append(f"{field}: sticks out of the room")

    for oid, o_u0, o_u1, o_z0, o_z1 in openings_by_wall.get(wid, []):
        if off < CLEARANCE_IN and _rects_overlap_2d(at, at + w, z, z + h, o_u0, o_u1, o_z0, o_z1):
            errors.append(f"{field}: overlaps opening {oid!r} on wall {wid!r}")

    return wid, pname, (float(at), float(at + w), float(off), float(off + d), float(z), float(z + h)), spec.solid and not spec.surface_mount


def _validate_room_surfaces(surfaces: Any, ceiling: float, errors: list[str]) -> None:
    if not isinstance(surfaces, dict):
        errors.append("surfaces: must be an object")
        return
    for key in ("walls", "ceiling", "floor", "base"):
        if key not in surfaces:
            errors.append(f"surfaces.{key}: missing required surface")
            continue
        surf = surfaces[key]
        if not isinstance(surf, dict):
            errors.append(f"surfaces.{key}: must be an object")
            continue
        fin = surf.get("finish")
        if not isinstance(fin, str) or fin not in FINISHES:
            errors.append(f"surfaces.{key}.finish: unknown finish {fin!r}")
        elif key == "base":
            if fin != "base":
                errors.append(f"surfaces.base.finish: must be 'base', got {fin!r}")
        elif FINISHES[fin].option_params is not None or fin == "base":
            errors.append(f"surfaces.{key}.finish: {fin!r} is not a room {key} finish")
        if "color" in surf and (not isinstance(surf["color"], str) or not HEX_RE.match(surf["color"])):
            errors.append(f"surfaces.{key}.color: must be a #rrggbb hex color")
        if key == "base":
            bh = surf.get("height", 3.25)
            if not _is_num(bh) or bh <= 0 or bh > ceiling:
                errors.append(f"surfaces.base.height: must be in (0, {ceiling}]")


def fill_room_defaults(room: dict[str, Any]) -> dict[str, Any]:
    """Populate omitted optional geometry defaults on openings and things in-place."""
    for op in room.get("openings") or ():
        if isinstance(op, dict):
            op.setdefault("z", 0)
    for th in room.get("things") or ():
        if isinstance(th, dict):
            th.setdefault("off", 0)
            spec = PARTS.get(th.get("part", ""))
            if spec is not None and "size" not in th:
                th["size"] = list(spec.default_size)
    return room


def validate_room(room: Any) -> list[WallGeom]:
    """Validate ``room.json`` data and return computed ``WallGeom`` list."""
    errors: list[str] = []
    if not isinstance(room, dict):
        raise ValidationError(["room: root must be an object"])

    if room.get("version") != 1:
        errors.append(f"version: expected 1, got {room.get('version')!r}")
    if room.get("kind") != "room":
        errors.append(f"kind: expected 'room', got {room.get('kind')!r}")
    if not isinstance(room.get("name"), str) or not room["name"].strip():
        errors.append("name: must be a non-empty string")

    ceiling = _read_measured(room.get("ceiling"), "ceiling", errors, positive=True)
    ceiling_val = ceiling if ceiling is not None else 96.0

    walls, wall_errs = compute_walls(room.get("walls"))
    errors.extend(wall_errs)
    walls_by_id = {w.id: w for w in walls}
    poly = [w.start for w in walls]

    # Openings
    openings = room.get("openings", [])
    openings_by_wall: dict[str, list[tuple[str, float, float, float, float]]] = {}
    if not isinstance(openings, list):
        errors.append("openings: must be a list")
        openings = []
    seen_open_ids: set[str] = set()
    for i, op in enumerate(openings):
        field = f"openings[{i}]"
        if not isinstance(op, dict):
            errors.append(f"{field}: must be an object")
            continue
        oid = _check_id(op.get("id"), f"{field}.id", seen_open_ids, errors, f"opening_{i}")
        if op.get("kind") not in VALID_OPENING_KINDS:
            errors.append(f"{field}.kind: must be one of {sorted(VALID_OPENING_KINDS)}, got {op.get('kind')!r}")
        _check_source(op, field, errors)
        _check_taped(op, VALID_OPENING_TAPED, field, errors)
        wid = op.get("wall")
        if not isinstance(wid, str) or wid not in walls_by_id:
            errors.append(f"{field}.wall: unknown wall {wid!r}")
            continue
        wall = walls_by_id[wid]
        at, width, z, height = op.get("at"), op.get("width"), op.get("z", 0), op.get("height")
        ok = True
        for k, val, pos in (("at", at, False), ("width", width, True), ("z", z, False), ("height", height, True)):
            if not _is_num(val) or (pos and val <= 0) or (not pos and val < 0):
                errors.append(f"{field}.{k}: must be a {'positive ' if pos else 'non-negative '}number")
                ok = False
        if not ok:
            continue
        at, width, z, height = float(at), float(width), float(z), float(height)
        if at + width > wall.length + FIT_TOL:
            errors.append(f"{field}: exceeds wall {wid!r} length ({at + width} > {wall.length})")
        if z + height > ceiling_val + FIT_TOL:
            errors.append(f"{field}: exceeds ceiling height ({z + height} > {ceiling_val})")
        if op.get("kind") == "door":
            if "hinge" in op and op["hinge"] not in ("start", "end"):
                errors.append(f"{field}.hinge: must be 'start' or 'end'")
            if "swing" in op and op["swing"] not in ("in", "out"):
                errors.append(f"{field}.swing: must be 'in' or 'out'")
        for prev_id, pu0, pu1, pz0, pz1 in openings_by_wall.get(wid, []):
            if _rects_overlap_2d(at, at + width, z, z + height, pu0, pu1, pz0, pz1):
                errors.append(f"{field}: overlaps opening {prev_id!r} on wall {wid!r}")
        openings_by_wall.setdefault(wid, []).append((oid, at, at + width, z, z + height))

    _validate_room_surfaces(room.get("surfaces"), ceiling_val, errors)

    # Things
    things = room.get("things", [])
    if not isinstance(things, list):
        errors.append("things: must be a list")
        things = []
    seen_thing_ids: set[str] = set()
    placed_things: list[tuple[str, str, str, tuple[float, float, float, float, float, float], bool]] = []
    for i, th in enumerate(things):
        field = f"things[{i}]"
        if not isinstance(th, dict):
            errors.append(f"{field}: must be an object")
            continue
        tid = _check_id(th.get("id"), f"{field}.id", seen_thing_ids, errors, f"thing_{i}")
        _check_source(th, field, errors)
        _check_taped(th, VALID_THING_TAPED, field, errors)
        placed = _validate_part_placement(th, field, walls_by_id, ceiling_val, openings_by_wall, errors)
        if placed:
            wid, pname, box, is_solid = placed
            for prev_id, p_wid, p_pname, p_box, p_solid in placed_things:
                if _clash(walls_by_id[wid], box, is_solid, walls_by_id[p_wid], p_box, p_solid):
                    errors.append(f"{field}: overlaps thing {prev_id!r} on wall {p_wid!r}")
            placed_things.append((tid, wid, pname, box, is_solid))

    # Lights
    lights = room.get("lights", [])
    if not isinstance(lights, list):
        errors.append("lights: must be a list")
        lights = []
    seen_light_ids: set[str] = set()
    for i, lt in enumerate(lights):
        field = f"lights[{i}]"
        if not isinstance(lt, dict):
            errors.append(f"{field}: must be an object")
            continue
        _check_id(lt.get("id"), f"{field}.id", seen_light_ids, errors, f"light_{i}")
        _check_source(lt, field, errors)
        pname = lt.get("part")
        if not isinstance(pname, str) or pname not in PARTS:
            errors.append(f"{field}.part: unknown part {pname!r}")
        elif not PARTS[pname].ceiling_mounted:
            errors.append(f"{field}.part: {pname!r} is not a ceiling-mounted light")
        lx, ly = lt.get("x"), lt.get("y")
        if not _is_num(lx) or not _is_num(ly):
            errors.append(f"{field}: x and y must be numbers")
        elif len(poly) >= 3 and not errors:
            if not point_in_polygon(float(lx), float(ly), poly):
                errors.append(f"{field}: light ({lx}, {ly}) is outside the room")

    if errors:
        raise ValidationError(errors)
    return walls


def walk_point(points: Sequence[Sequence[float]], t: float) -> tuple[float, float]:
    """Evaluate a smooth Bezier walk path through 2 to 4 floor points at parameter ``t`` in [0, 1]."""
    n = len(points) - 1
    x = sum(math.comb(n, k) * ((1.0 - t) ** (n - k)) * (t ** k) * float(points[k][0]) for k in range(n + 1))
    y = sum(math.comb(n, k) * ((1.0 - t) ** (n - k)) * (t ** k) * float(points[k][1]) for k in range(n + 1))
    return (x, y)


def walk_samples(points: Sequence[Sequence[float]], steps: int = 200) -> list[tuple[float, float]]:
    """Sample ``steps + 1`` points evenly in parameter along a walk path."""
    return [walk_point(points, i / steps) for i in range(steps + 1)]


def _check_walk(
    walk: Any,
    seen_view_ids: set[str],
    poly: list[tuple[float, float]],
    solid_boxes: list[tuple[str, WallGeom, tuple[float, float, float, float, float, float]]],
    errors: list[str],
) -> None:
    if walk is None:
        return
    if not isinstance(walk, dict):
        errors.append("walk: must be null or an object with 'view' and 'points'")
        return
    vid = walk.get("view")
    if not isinstance(vid, str) or vid not in seen_view_ids:
        errors.append(f"walk.view: unknown view {vid!r}")
    pts = walk.get("points")
    if (
        not isinstance(pts, list)
        or not (2 <= len(pts) <= 4)
        or not all(isinstance(p, (list, tuple)) and len(p) == 2 and all(_is_num(c) for c in p) for p in pts)
    ):
        errors.append("walk.points: must be a list of 2 to 4 [x, y] floor points")
        return

    samples = walk_samples(pts, 200)
    total_len = sum(
        math.hypot(samples[i + 1][0] - samples[i][0], samples[i + 1][1] - samples[i][1])
        for i in range(len(samples) - 1)
    )
    if total_len <= 1e-3:
        errors.append("walk.points: path must have positive length")
        return

    if len(poly) >= 3:
        for px, py in samples:
            if not point_in_polygon(px, py, poly):
                errors.append(f"walk: path point ({px:.1f}, {py:.1f}) is outside the room")
                break

    for label, w, box in solid_boxes:
        if box[4] >= WALK_HEIGHT_IN - 1e-6 or box[5] <= 1e-6:
            continue
        min_d = min(
            (lambda lx, ly: math.hypot(max(box[0] - lx, 0.0, lx - box[1]), max(box[2] - ly, 0.0, ly - box[3])))(
                *w.world_to_local(px, py, 0.0)[:2]
            )
            for px, py in samples
        )
        if min_d < WALK_CLEARANCE_IN - 1e-6:
            errors.append(f"walk: too close to {label} ({min_d:.2f}\" < {WALK_CLEARANCE_IN}\")")


def _check_eye_clearance(
    eye: Any,
    field: str,
    walls: list[WallGeom],
    poly: list[tuple[float, float]],
    ceiling: float,
    solid_boxes: list[tuple[str, WallGeom, tuple[float, float, float, float, float, float]]],
    errors: list[str],
) -> tuple[float, float, float] | None:
    if not isinstance(eye, (list, tuple)) or len(eye) != 3 or not all(_is_num(v) for v in eye):
        errors.append(f"{field}: must be [x, y, z] numbers")
        return None
    ex, ey, ez = float(eye[0]), float(eye[1]), float(eye[2])
    if len(poly) >= 3:
        if not point_in_polygon(ex, ey, poly):
            errors.append(f"{field}: point ({ex}, {ey}, {ez}) is outside the room")
            return None
        for w in walls:
            d = dist_point_to_segment(ex, ey, w.start[0], w.start[1], w.end[0], w.end[1])
            if d < CLEARANCE_IN - 1e-6:
                errors.append(f"{field}: too close to wall {w.id!r} ({d:.2f}\" < {CLEARANCE_IN}\")")
    if ez < CLEARANCE_IN - 1e-6 or ez > ceiling - CLEARANCE_IN + 1e-6:
        errors.append(f"{field}: height z={ez}\" must be within [{CLEARANCE_IN}, {ceiling - CLEARANCE_IN}]")
    for label, w, box in solid_boxes:
        lx, ly, lz = w.world_to_local(ex, ey, ez)
        d = dist_point_to_aabb((lx, ly, lz), (box[0], box[2], box[4]), (box[1], box[3], box[5]))
        if d < CLEARANCE_IN - 1e-6:
            errors.append(f"{field}: too close to solid thing {label!r} ({d:.2f}\" < {CLEARANCE_IN}\")")
    return ex, ey, ez


def _find_needs_cycle(deps: dict[str, set[str]]) -> list[str] | None:
    state: dict[str, int] = {}  # 0=unvisited, 1=visiting, 2=done
    stack: list[str] = []

    def dfs(u: str) -> list[str] | None:
        state[u] = 1
        stack.append(u)
        for v in sorted(deps.get(u, ())):
            st = state.get(v, 0)
            if st == 1:
                return stack[stack.index(v):] + [v]
            if st == 0:
                cyc = dfs(v)
                if cyc:
                    return cyc
        stack.pop()
        state[u] = 2
        return None

    for node in sorted(deps):
        if state.get(node, 0) == 0:
            cyc = dfs(node)
            if cyc:
                return cyc
    return None


def selected(design: dict[str, Any], ids: Iterable[str]) -> set[str]:
    """Resolve active options from ``ids`` respecting ``group`` exclusion and ``needs``."""
    opts = design.get("options", [])
    by_id = {o["id"]: o for o in opts}
    ordered_ids = list(ids) if isinstance(ids, (list, tuple)) else [o["id"] for o in opts if o["id"] in set(ids)]
    for oid in ids:
        if oid not in by_id:
            raise ValueError(f"Unknown option id: {oid!r}")

    active_by_group: dict[str, str] = {}
    ungrouped: set[str] = set()
    for oid in ordered_ids:
        grp = by_id[oid].get("group")
        if grp:
            active_by_group[grp] = oid
        else:
            ungrouped.add(oid)

    picked = ungrouped | set(active_by_group.values())

    @lru_cache(maxsize=None)
    def is_on(oid: str) -> bool:
        needs = by_id[oid].get("needs")
        return oid in picked and (not needs or eval_expr(needs, {v for v in expr_vars(needs) if is_on(v)}))

    return {oid for oid in picked if is_on(oid)}


def keep_id(thing_id: str) -> str:
    return f"keep_{thing_id}"


def split_removable(design: dict[str, Any], room: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    """Turn every room thing that some option removes into an always-picked option ``keep_<id>``.

    It then gets its own layer, so whatever is behind it (a new wall finish too) shows once it is gone.
    """
    removers: dict[str, list[str]] = {}
    for o in design["options"]:
        for tid in o.get("remove") or ():
            removers.setdefault(tid, []).append(o["id"])
    keeps = [
        {"id": keep_id(t["id"]), "name": t["id"], "parts": [t],
         "needs": " and ".join(f"not {oid}" for oid in removers[t["id"]])}
        for t in room.get("things", []) if t["id"] in removers
    ]
    return (
        {**design, "options": design["options"] + keeps},
        {**room, "things": [t for t in room.get("things", []) if t["id"] not in removers]},
    )


def can_be_together(design: dict[str, Any], id_a: str, id_b: str) -> bool:
    """Return True iff there exists a valid selection containing both ``id_a`` and ``id_b``."""
    if id_a == id_b:
        return True
    opts = design.get("options", [])
    by_id = {o["id"]: o for o in opts}
    oa, ob = by_id[id_a], by_id[id_b]
    if oa.get("group") and oa.get("group") == ob.get("group"):
        return False

    # Collect transitive needs closure of {id_a, id_b} plus any groups those options belong to
    deps: dict[str, set[str]] = {}
    for o in opts:
        deps[o["id"]] = expr_vars(o["needs"]) if o.get("needs") else set()

    relevant: set[str] = set()
    queue = [id_a, id_b]
    while queue:
        cur = queue.pop()
        if cur in relevant:
            continue
        relevant.add(cur)
        for nxt in deps.get(cur, ()):
            if nxt in by_id and nxt not in relevant:
                queue.append(nxt)
        grp = by_id[cur].get("group")
        if grp:
            for o in opts:
                if o.get("group") == grp and o["id"] not in relevant:
                    queue.append(o["id"])

    # Partition relevant options into grouped choices and independent add-ons (with id_a, id_b forced on)
    fixed_groups: dict[str, str] = {}
    for forced in (id_a, id_b):
        grp = by_id[forced].get("group")
        if grp:
            fixed_groups[grp] = forced

    groups: dict[str, list[str | None]] = {}
    addons: list[str] = []
    for oid in sorted(relevant):
        if oid in (id_a, id_b):
            continue
        grp = by_id[oid].get("group")
        if grp:
            if grp in fixed_groups:
                continue  # other options in a forced group cannot be picked
            groups.setdefault(grp, [None]).append(oid)
        else:
            addons.append(oid)

    # Search over assignments of relevant groups and addons
    choices: list[list[str | None]] = list(groups.values()) + [[None, oid] for oid in addons]

    def search(idx: int, picked: list[str]) -> bool:
        if idx == len(choices):
            act = selected(design, picked)
            return id_a in act and id_b in act
        for ch in choices[idx]:
            if ch is not None:
                picked.append(ch)
            if search(idx + 1, picked):
                return True
            if ch is not None:
                picked.pop()
        return False

    return search(0, [id_a, id_b])


def validate_design(design: Any, room: dict[str, Any]) -> None:
    """Validate ``design.json`` against ``room.json``."""
    walls = validate_room(room)
    walls_by_id = {w.id: w for w in walls}
    poly = [w.start for w in walls]
    ceiling = float(room["ceiling"]["value"])

    openings_by_wall: dict[str, list[tuple[str, float, float, float, float]]] = {}
    for op in room.get("openings", []):
        openings_by_wall.setdefault(op["wall"], []).append(
            (op["id"], float(op["at"]), float(op["at"]) + float(op["width"]),
             float(op.get("z", 0)), float(op.get("z", 0)) + float(op["height"]))
        )

    room_things: dict[str, tuple[str, tuple[float, float, float, float, float, float], bool]] = {}
    for th in room.get("things", []):
        spec = PARTS[th["part"]]
        w, d, h = th.get("size", spec.default_size)
        at, off, z = float(th["at"]), float(th.get("off", 0)), float(th["z"])
        box = (at, at + float(w), off, off + float(d), z, z + float(h))
        room_things[th["id"]] = (th["wall"], box, spec.solid and not spec.surface_mount)

    errors: list[str] = []
    if not isinstance(design, dict):
        raise ValidationError(["design: root must be an object"])

    if design.get("version") != 1:
        errors.append(f"version: expected 1, got {design.get('version')!r}")
    if not isinstance(design.get("title"), str) or not design["title"].strip():
        errors.append("title: must be a non-empty string")

    options = design.get("options")
    if not isinstance(options, list):
        raise ValidationError(errors + ["options: must be a list"])

    seen_opt_ids: set[str] = set()
    for i, opt in enumerate(options):
        field = f"options[{i}]"
        if not isinstance(opt, dict):
            errors.append(f"{field}: must be an object")
            continue
        oid = opt.get("id")
        if not isinstance(oid, str) or not oid.isidentifier() or keyword.iskeyword(oid):
            errors.append(f"{field}.id: must be a valid identifier string, got {oid!r}")
        elif oid in seen_opt_ids or oid.startswith("keep_"):
            errors.append(f"{field}.id: duplicate or reserved option id {oid!r}")
        if isinstance(oid, str):
            seen_opt_ids.add(oid)
        if not isinstance(opt.get("name"), str) or not opt["name"].strip():
            errors.append(f"{field}.name: must be a non-empty string")
        if "text" in opt and opt["text"] is not None and not isinstance(opt["text"], str):
            errors.append(f"{field}.text: must be a string")
        if "group" in opt and opt["group"] is not None and not isinstance(opt["group"], str):
            errors.append(f"{field}.group: must be a string")

    # Validate needs, near, remove, parts, finishes
    deps: dict[str, set[str]] = {}
    opt_boxes: dict[str, list[tuple[str, tuple[float, float, float, float, float, float], bool]]] = {}
    solid_boxes: list[tuple[str, WallGeom, tuple[float, float, float, float, float, float]]] = []
    for tid, (wid, box, is_solid) in room_things.items():
        if is_solid:
            solid_boxes.append((f"thing:{tid}", walls_by_id[wid], box))

    for i, opt in enumerate(options):
        if not isinstance(opt, dict):
            continue
        oid = opt.get("id", f"opt_{i}")
        field = f"options[{i}]"

        if "needs" in opt and opt["needs"] is not None:
            try:
                refs = expr_vars(opt["needs"])
            except ValueError as exc:
                errors.append(f"{field}.needs: {exc}")
                refs = set()
            unknown = sorted(refs - seen_opt_ids)
            if unknown:
                errors.append(f"{field}.needs: references unknown option(s) {unknown}")
            deps[oid] = refs & seen_opt_ids
        else:
            deps[oid] = set()

        if "near" in opt and opt["near"] is not None:
            if not isinstance(opt["near"], list) or not all(isinstance(x, str) for x in opt["near"]):
                errors.append(f"{field}.near: must be a list of option ids")
            else:
                unknown_near = [x for x in opt["near"] if x not in seen_opt_ids or x == oid]
                if unknown_near:
                    errors.append(f"{field}.near: invalid option reference(s) {unknown_near}")

        if "remove" in opt and opt["remove"] is not None:
            if not isinstance(opt["remove"], list) or not all(isinstance(x, str) for x in opt["remove"]):
                errors.append(f"{field}.remove: must be a list of thing ids")
            else:
                unknown_rm = [x for x in opt["remove"] if x not in room_things]
                if unknown_rm:
                    errors.append(f"{field}.remove: unknown room thing(s) {unknown_rm}")

        if "parts" in opt and opt["parts"] is not None:
            if not isinstance(opt["parts"], list):
                errors.append(f"{field}.parts: must be a list")
            else:
                boxes = []
                for j, part in enumerate(opt["parts"]):
                    pfield = f"{field}.parts[{j}]"
                    if not isinstance(part, dict):
                        errors.append(f"{pfield}: must be an object")
                        continue
                    placed = _validate_part_placement(part, pfield, walls_by_id, ceiling, openings_by_wall, errors)
                    if placed:
                        wid, pname, box, is_solid = placed
                        boxes.append((wid, box, is_solid))
                        if is_solid:
                            solid_boxes.append((f"{oid}:{pname}", walls_by_id[wid], box))
                opt_boxes[oid] = boxes

        if "finish" in opt and opt["finish"] is not None:
            fin = opt["finish"]
            ffield = f"{field}.finish"
            if not isinstance(fin, dict):
                errors.append(f"{ffield}: must be an object")
            else:
                kind = fin.get("kind")
                params = FINISHES[kind].option_params if isinstance(kind, str) and kind in FINISHES else None
                if params is None:
                    ok = sorted(n for n, f in FINISHES.items() if f.option_params is not None)
                    errors.append(f"{ffield}.kind: {kind!r} is not a wall finish for an option; use one of {ok}")
                elif extra := set(fin) - params - {"kind", "wall", "from", "to"}:
                    errors.append(f"{ffield}: {kind} does not know {sorted(extra)}, only {sorted(params)}")
                wid = fin.get("wall")
                if not isinstance(wid, str) or wid not in walls_by_id:
                    errors.append(f"{ffield}.wall: unknown wall {wid!r}")
                z0, z1 = fin.get("from"), fin.get("to")
                if not _is_num(z0) or not _is_num(z1) or z0 < 0 or z1 > ceiling or z0 >= z1:
                    errors.append(f"{ffield}: 'from' and 'to' must satisfy 0 <= from < to <= {ceiling}")
                if "color" in fin and (not isinstance(fin["color"], str) or not HEX_RE.match(fin["color"])):
                    errors.append(f"{ffield}.color: must be a #rrggbb hex color")
                if "tile" in fin:
                    tl = fin["tile"]
                    if not isinstance(tl, (list, tuple)) or len(tl) != 2 or not all(_is_num(x) and x > 0 for x in tl):
                        errors.append(f"{ffield}.tile: must be [width, height] of positive numbers")
                for num_k in ("board", "panel"):
                    if num_k in fin and (not _is_num(fin[num_k]) or fin[num_k] <= 0):
                        errors.append(f"{ffield}.{num_k}: must be a positive number")
                if "base_height" in fin and (not _is_num(fin["base_height"]) or fin["base_height"] < 0):
                    errors.append(f"{ffield}.base_height: must be a non-negative number")
                if "trim" in fin and not isinstance(fin["trim"], bool):
                    errors.append(f"{ffield}.trim: must be a boolean")

        if "hours" in opt and opt["hours"] is not None:
            if not _is_num(opt["hours"]) or opt["hours"] < 0:
                errors.append(f"{field}.hours: must be a non-negative number")
        if "work" in opt and opt["work"] is not None:
            if opt["work"] not in VALID_WORK_KINDS:
                errors.append(f"{field}.work: must be one of {sorted(VALID_WORK_KINDS)}, got {opt['work']!r}")
        if "materials" in opt and opt["materials"] is not None:
            if not _is_num(opt["materials"]) or opt["materials"] < 0:
                errors.append(f"{field}.materials: must be a non-negative number")
        if "drying_days" in opt and opt["drying_days"] is not None:
            dd = opt["drying_days"]
            if not isinstance(dd, int) or isinstance(dd, bool) or dd < 0:
                errors.append(f"{field}.drying_days: must be a non-negative integer")
        if "private" in opt and opt["private"] is not None:
            if not isinstance(opt["private"], list):
                errors.append(f"{field}.private: must be a list")
            else:
                for j, pitem in enumerate(opt["private"]):
                    pfield = f"{field}.private[{j}]"
                    if not isinstance(pitem, dict):
                        errors.append(f"{pfield}: must be an object")
                        continue
                    if not isinstance(pitem.get("name"), str) or not pitem["name"].strip():
                        errors.append(f"{pfield}.name: must be a non-empty string")
                    if "hours" in pitem and pitem["hours"] is not None:
                        if not _is_num(pitem["hours"]) or pitem["hours"] < 0:
                            errors.append(f"{pfield}.hours: must be a non-negative number")
                    if "materials" in pitem and pitem["materials"] is not None:
                        if not _is_num(pitem["materials"]) or pitem["materials"] < 0:
                            errors.append(f"{pfield}.materials: must be a non-negative number")
                    if "work" in pitem and pitem["work"] is not None:
                        if pitem["work"] not in VALID_WORK_KINDS:
                            errors.append(f"{pfield}.work: must be one of {sorted(VALID_WORK_KINDS)}, got {pitem['work']!r}")

    cyc = _find_needs_cycle(deps)
    if cyc:
        errors.append(f"options: cyclic 'needs' dependency: {' -> '.join(cyc)}")

    # Overlaps among everything that can be in the room together, and `near` lists that can't be
    if not errors:
        full, fixed = split_removable(design, room)
        for th in room.get("things", []):
            if th not in fixed["things"]:
                opt_boxes[keep_id(th["id"])] = [room_things[th["id"]]]
        for th in fixed["things"]:
            for oid, boxes in opt_boxes.items():
                for wid, box, solid in boxes:
                    t_wid, t_box, t_solid = room_things[th["id"]]
                    if _clash(walls_by_id[wid], box, solid, walls_by_id[t_wid], t_box, t_solid):
                        errors.append(f"options: {oid!r} overlaps room thing {th['id']!r} on wall {t_wid!r}")
        for i, opt in enumerate(options):
            group = [opt["id"], *(opt.get("near") or ())]
            for a, b in itertools.combinations(group, 2):
                if not can_be_together(design, a, b):
                    errors.append(f"options[{i}].near: {a!r} and {b!r} can never be chosen together")
        design = full
        opt_ids = [o["id"] for o in full["options"]]
        for i, a in enumerate(opt_ids):
            for b in opt_ids[i + 1:]:
                if not can_be_together(design, a, b):
                    continue
                for wid_a, box_a, sol_a in opt_boxes.get(a, ()):
                    for wid_b, box_b, sol_b in opt_boxes.get(b, ()):
                        if _clash(walls_by_id[wid_a], box_a, sol_a, walls_by_id[wid_b], box_b, sol_b):
                            errors.append(
                                f"options: compatible options {a!r} and {b!r} have overlapping parts on wall {wid_a!r}"
                            )

    # Looks
    looks = design.get("looks", [])
    if not isinstance(looks, list):
        errors.append("looks: must be a list")
    else:
        for i, lk in enumerate(looks):
            lfield = f"looks[{i}]"
            if not isinstance(lk, dict):
                errors.append(f"{lfield}: must be an object")
                continue
            if not isinstance(lk.get("name"), str) or not lk["name"].strip():
                errors.append(f"{lfield}.name: must be a non-empty string")
            lopts = lk.get("options")
            if not isinstance(lopts, list) or not all(isinstance(x, str) for x in lopts):
                errors.append(f"{lfield}.options: must be a list of option ids")
            else:
                bad = [x for x in lopts if x not in seen_opt_ids]
                if bad:
                    errors.append(f"{lfield}.options: unknown option id(s) {bad}")

    # Views
    views = design.get("views", [])
    if not isinstance(views, list) or not views:
        errors.append("views: must be a non-empty list")
        views = []
    seen_view_ids: set[str] = set()
    for i, vw in enumerate(views):
        vfield = f"views[{i}]"
        if not isinstance(vw, dict):
            errors.append(f"{vfield}: must be an object")
            continue
        _check_id(vw.get("id"), f"{vfield}.id", seen_view_ids, errors, f"view_{i}")
        if not isinstance(vw.get("name"), str) or not vw["name"].strip():
            errors.append(f"{vfield}.name: must be a non-empty string")
        eye = _check_eye_clearance(vw.get("eye"), f"{vfield}.eye", walls, poly, ceiling, solid_boxes, errors)
        la = vw.get("look_at")
        if not isinstance(la, (list, tuple)) or len(la) != 3 or not all(_is_num(x) for x in la):
            errors.append(f"{vfield}.look_at: must be [x, y, z] numbers")
        elif eye is not None and math.dist(eye, (float(la[0]), float(la[1]), float(la[2]))) < 1e-3:
            errors.append(f"{vfield}.look_at: must differ from eye")
        fov = vw.get("fov")
        if not _is_num(fov) or fov <= 0 or fov >= 180:
            errors.append(f"{vfield}.fov: must be in (0, 180)")
        sz = vw.get("size")
        if (not isinstance(sz, (list, tuple)) or len(sz) != 2 or
                not all(isinstance(x, int) and not isinstance(x, bool) and x > 0 for x in sz)):
            errors.append(f"{vfield}.size: must be [width, height] positive integers")

    # Stops
    stops = design.get("stops", [])
    if not isinstance(stops, list):
        errors.append("stops: must be a list")
        stops = []
    seen_stop_ids: set[str] = set()
    for i, st in enumerate(stops):
        sfield = f"stops[{i}]"
        if not isinstance(st, dict):
            errors.append(f"{sfield}: must be an object")
            continue
        _check_id(st.get("id"), f"{sfield}.id", seen_stop_ids, errors, f"stop_{i}", seen_view_ids)
        if not isinstance(st.get("name"), str) or not st["name"].strip():
            errors.append(f"{sfield}.name: must be a non-empty string")
        _check_eye_clearance(st.get("eye"), f"{sfield}.eye", walls, poly, ceiling, solid_boxes, errors)

    # Walk path (optional)
    _check_walk(design.get("walk"), seen_view_ids, poly, solid_boxes, errors)

    if errors:
        raise ValidationError(errors)
