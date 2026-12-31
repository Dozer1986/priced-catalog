"""Definition and validation of observations.json."""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

from PIL import Image

DEFAULT_FOCAL_MM_EQ = 26.0
OUTLET_SIZE = (2.75, 0.3, 4.5)  # width, depth, height in inches

_OPENING_CORNERS = {"bottom_start", "bottom_end", "top_start", "top_end"}
_OPENING_EDGES = {"bottom", "top", "start", "end"}
_WALL_EDGES = {"floor", "ceiling", "start", "end"}
_THING_CORNERS = {
    f"{u}_{v}_{z}"
    for u in ("start", "end")
    for v in ("wall", "front")
    for z in ("bottom", "top")
}


class ValidationError(ValueError):
    """Raised when observations.json fails schema or semantic validation."""


def _is_finite_number(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val)


def _validate_xy(pt: Any, width: int, height: int, ctx: str) -> list[float]:
    if not isinstance(pt, (list, tuple)) or len(pt) != 2:
        raise ValidationError(f"{ctx}: expected [x, y] pixel coordinates")
    x, y = pt
    if not (_is_finite_number(x) and _is_finite_number(y)):
        raise ValidationError(f"{ctx}: pixel coordinates must be finite numbers")
    if x < 0 or x > width or y < 0 or y > height:
        raise ValidationError(
            f"{ctx}: pixel [{x}, {y}] out of image bounds [0..{width}, 0..{height}]"
        )
    return [float(x), float(y)]


def _validate_ref(kind: str, ref: Any, ctx: str) -> dict[str, Any]:
    if not isinstance(ref, dict):
        raise ValidationError(f"{ctx}: 'ref' must be an object")
    rtype = ref.get("type")
    if kind == "point":
        if rtype == "corner":
            if not isinstance(ref.get("wall"), str) or not ref["wall"]:
                raise ValidationError(f"{ctx}: corner ref needs non-empty 'wall'")
            if ref.get("end") not in ("start", "end"):
                raise ValidationError(f"{ctx}: corner ref 'end' must be 'start' or 'end'")
            if ref.get("level") not in ("floor", "ceiling"):
                raise ValidationError(f"{ctx}: corner ref 'level' must be 'floor' or 'ceiling'")
            return dict(ref)
        if rtype == "opening_corner":
            if not isinstance(ref.get("id"), str) or not ref["id"]:
                raise ValidationError(f"{ctx}: opening_corner ref needs non-empty 'id'")
            if ref.get("corner") not in _OPENING_CORNERS:
                raise ValidationError(
                    f"{ctx}: opening_corner 'corner' must be one of {sorted(_OPENING_CORNERS)}"
                )
            return dict(ref)
        if rtype == "thing_corner":
            if not isinstance(ref.get("id"), str) or not ref["id"]:
                raise ValidationError(f"{ctx}: thing_corner ref needs non-empty 'id'")
            if ref.get("corner") not in _THING_CORNERS:
                raise ValidationError(
                    f"{ctx}: thing_corner 'corner' must be one of {sorted(_THING_CORNERS)}"
                )
            return dict(ref)
        raise ValidationError(
            f"{ctx}: point mark ref type must be 'corner', 'opening_corner', or 'thing_corner'"
        )

    if kind == "line":
        if rtype == "wall_edge":
            if not isinstance(ref.get("wall"), str) or not ref["wall"]:
                raise ValidationError(f"{ctx}: wall_edge ref needs non-empty 'wall'")
            if ref.get("edge") not in _WALL_EDGES:
                raise ValidationError(
                    f"{ctx}: wall_edge 'edge' must be one of {sorted(_WALL_EDGES)}"
                )
            return dict(ref)
        if rtype == "opening_edge":
            if not isinstance(ref.get("id"), str) or not ref["id"]:
                raise ValidationError(f"{ctx}: opening_edge ref needs non-empty 'id'")
            if ref.get("edge") not in _OPENING_EDGES:
                raise ValidationError(
                    f"{ctx}: opening_edge 'edge' must be one of {sorted(_OPENING_EDGES)}"
                )
            return dict(ref)
        raise ValidationError(
            f"{ctx}: line mark ref type must be 'wall_edge' or 'opening_edge'"
        )

    if kind == "outline":
        if rtype != "outlet_outline":
            raise ValidationError(f"{ctx}: outline mark ref type must be 'outlet_outline'")
        if not isinstance(ref.get("id"), str) or not ref["id"]:
            raise ValidationError(f"{ctx}: outlet_outline ref needs non-empty 'id'")
        return dict(ref)

    raise ValidationError(f"{ctx}: unknown mark kind {kind!r}")


def extract_exif_focal_mm_eq(image_path: Path) -> float | None:
    """Read 35mm-equivalent focal length from image EXIF when present."""
    if not image_path.is_file():
        return None
    try:
        with Image.open(image_path) as img:
            exif = img.getexif()
            if not exif:
                return None
            exif_ifd = exif.get_ifd(0x8769)
            for container in (exif_ifd, exif):
                val = container.get(0xA405)  # FocalLengthIn35mmFilm
                if val is not None:
                    f = float(val)
                    if math.isfinite(f) and f > 0:
                        return f
            # Fallback: compute from FocalLength + FocalPlaneXResolution if available
            f_mm = exif_ifd.get(0x920A) or exif.get(0x920A)
            res_x = exif_ifd.get(0xA20E) or exif.get(0xA20E)
            unit = exif_ifd.get(0xA210) or exif.get(0xA210)
            px_w = max(img.size)
            if f_mm and res_x and unit in (2, 3):
                mm_per_unit = 25.4 if unit == 2 else 10.0
                sensor_w_mm = px_w / (float(res_x) / mm_per_unit)
                if sensor_w_mm > 0:
                    f_eq = float(f_mm) * (36.0 / sensor_w_mm)
                    if math.isfinite(f_eq) and f_eq > 0:
                        return f_eq
    except OSError:
        return None
    return None


def focal_mm_eq_to_px(focal_mm_eq: float, width: int, height: int) -> float:
    """Convert 35mm-equivalent focal length to pixels using 36mm full-frame width."""
    return (focal_mm_eq / 36.0) * float(max(width, height))


def focal_px_to_mm_eq(focal_px: float, width: int, height: int) -> float:
    """Convert pixel focal length back to 35mm-equivalent mm."""
    return focal_px * 36.0 / float(max(width, height))


def _check_room_refs(mark_ref: dict[str, Any], room: dict[str, Any], ctx: str) -> None:
    wall_ids = {w["id"] for w in room.get("walls", [])}
    opening_ids = {o["id"] for o in room.get("openings", [])}
    thing_ids = {t["id"] for t in room.get("things", [])}
    rtype = mark_ref["type"]
    if rtype in ("corner", "wall_edge"):
        if mark_ref["wall"] not in wall_ids:
            raise ValidationError(f"{ctx}: unknown wall {mark_ref['wall']!r}")
    elif rtype in ("opening_corner", "opening_edge"):
        if mark_ref["id"] not in opening_ids:
            raise ValidationError(f"{ctx}: unknown opening {mark_ref['id']!r}")
    elif rtype in ("thing_corner", "outlet_outline"):
        if mark_ref["id"] not in thing_ids:
            raise ValidationError(f"{ctx}: unknown thing {mark_ref['id']!r}")


def validate_observations(
    obs: Any,
    room: dict[str, Any] | None = None,
    base_dir: Path | None = None,
) -> dict[str, Any]:
    """Validate an observations dict and return a normalized copy with resolved focal lengths."""
    if not isinstance(obs, dict):
        raise ValidationError("observations must be a JSON object")
    if obs.get("version") != 1:
        raise ValidationError(f"unsupported observations version: {obs.get('version')!r}")

    photos = obs.get("photos")
    if not isinstance(photos, list) or not photos:
        raise ValidationError("'photos' must be a non-empty list")

    norm_photos: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for idx, photo in enumerate(photos):
        ctx = f"photos[{idx}]"
        if not isinstance(photo, dict):
            raise ValidationError(f"{ctx} must be an object")
        file_rel = photo.get("file")
        if not isinstance(file_rel, str) or not file_rel.strip():
            raise ValidationError(f"{ctx}.file must be a non-empty string")
        pid = photo.get("id") or Path(file_rel).stem
        if not isinstance(pid, str) or not pid.strip():
            raise ValidationError(f"{ctx}.id must be a non-empty string")
        if pid in seen_ids:
            raise ValidationError(f"{ctx}: duplicate photo id {pid!r}")
        seen_ids.add(pid)

        size = photo.get("size")
        if (
            not isinstance(size, (list, tuple))
            or len(size) != 2
            or not all(isinstance(v, int) and not isinstance(v, bool) and v > 0 for v in size)
        ):
            raise ValidationError(f"{ctx}.size must be [width, height] positive integers")
        width, height = int(size[0]), int(size[1])

        exif_mm = None
        if base_dir is not None:
            img_path = Path(file_rel) if Path(file_rel).is_absolute() else base_dir / file_rel
            exif_mm = extract_exif_focal_mm_eq(img_path)

        raw_mm = photo.get("focal_mm_eq")
        raw_px = photo.get("focal_px")
        if raw_mm is not None and (not _is_finite_number(raw_mm) or raw_mm <= 0):
            raise ValidationError(f"{ctx}.focal_mm_eq must be a positive number")
        if raw_px is not None and (not _is_finite_number(raw_px) or raw_px <= 0):
            raise ValidationError(f"{ctx}.focal_px must be a positive number")

        if exif_mm is not None:
            focal_mm_eq = float(exif_mm)
            focal_source = "exif"
        elif raw_mm is not None:
            focal_mm_eq = float(raw_mm)
            focal_source = "observations"
        elif raw_px is not None:
            focal_mm_eq = focal_px_to_mm_eq(float(raw_px), width, height)
            focal_source = "observations"
        else:
            focal_mm_eq = DEFAULT_FOCAL_MM_EQ
            focal_source = "default"

        focal_px = (
            float(raw_px)
            if (raw_px is not None and exif_mm is None)
            else focal_mm_eq_to_px(focal_mm_eq, width, height)
        )

        marks = photo.get("marks")
        if not isinstance(marks, list):
            raise ValidationError(f"{ctx}.marks must be a list")

        norm_marks: list[dict[str, Any]] = []
        for m_idx, mark in enumerate(marks):
            mctx = f"{ctx}.marks[{m_idx}]"
            if not isinstance(mark, dict):
                raise ValidationError(f"{mctx} must be an object")
            kind = mark.get("kind")
            if kind not in ("point", "line", "outline"):
                raise ValidationError(f"{mctx}.kind must be 'point', 'line', or 'outline'")
            weight = mark.get("weight")
            if not _is_finite_number(weight) or float(weight) <= 0:
                raise ValidationError(f"{mctx}.weight must be a positive finite number")
            ref = _validate_ref(kind, mark.get("ref"), mctx)
            if room is not None:
                _check_room_refs(ref, room, mctx)

            nmark: dict[str, Any] = {
                "kind": kind,
                "ref": ref,
                "weight": float(weight),
            }
            if kind == "point":
                nmark["px"] = _validate_xy(mark.get("px"), width, height, f"{mctx}.px")
            elif kind == "line":
                pts = mark.get("pts")
                if not isinstance(pts, (list, tuple)) or len(pts) != 2:
                    raise ValidationError(f"{mctx}.pts must be two [x, y] points")
                p1 = _validate_xy(pts[0], width, height, f"{mctx}.pts[0]")
                p2 = _validate_xy(pts[1], width, height, f"{mctx}.pts[1]")
                if math.hypot(p2[0] - p1[0], p2[1] - p1[1]) < 1.0:
                    raise ValidationError(f"{mctx}.pts endpoints are too close together")
                nmark["pts"] = [p1, p2]
            else:  # outline (4 corners in order: bottom_start, bottom_end, top_end, top_start)
                pts = mark.get("pts")
                if not isinstance(pts, (list, tuple)) or len(pts) != 4:
                    raise ValidationError(f"{mctx}.pts must be four [x, y] corners")
                nmark["pts"] = [
                    _validate_xy(pts[k], width, height, f"{mctx}.pts[{k}]") for k in range(4)
                ]
            norm_marks.append(nmark)

        norm_photos.append(
            {
                "id": pid,
                "file": file_rel,
                "size": [width, height],
                "focal_mm_eq": focal_mm_eq,
                "focal_px": focal_px,
                "focal_source": focal_source,
                "marks": norm_marks,
            }
        )

    out: dict[str, Any] = {"version": 1, "photos": norm_photos}
    if "room" in obs:
        out["room"] = obs["room"]
    return out


def load_observations(
    path: str | Path,
    room: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Load and validate an observations.json file."""
    p = Path(path)
    data = json.loads(p.read_text(encoding="utf-8"))
    return validate_observations(data, room=room, base_dir=p.parent)
