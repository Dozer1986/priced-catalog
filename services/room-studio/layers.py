# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "pillow", "opencv-python-headless==4.11.0.86"]
# ///
"""Cut EXR renders into WebP layers + boxes.json, compute depth order, and compose."""
from __future__ import annotations

import json
import math
import os
import sys
from functools import lru_cache
from pathlib import Path
from typing import Any, Callable, Iterable

os.environ["OPENCV_IO_ENABLE_OPENEXR"] = "1"

import cv2
import numpy as np
from PIL import Image

from jobs import DIM, Plan, pending_jobs, plan_jobs
from schema import WALK_FRAMES, can_be_together, selected, split_removable

EXP = 1.12
WEBP_QUALITY = {"view": 85, "stop": 85}
CHANGE_QUALITY = 95  # shadows and reflected light are smooth: they stay small, and blotches would show on a plain wall


def show(x: np.ndarray) -> np.ndarray:
    """Apply Room Studio exposure and sRGB tone curve to linear RGB float32 array."""
    x = x * EXP
    x = np.where(x > 0.6, 0.6 + 0.4 * (1.0 - np.exp(-(x - 0.6) / 0.4)), x)
    srgb = np.where(
        x <= 0.0031308,
        x * 12.92,
        1.055 * np.clip(x, 1e-9, None) ** (1.0 / 2.4) - 0.055,
    )
    return (np.clip(srgb, 0.0, 1.0) * 255.0).astype(np.float32)


def _fill(x: np.ndarray, free: np.ndarray) -> np.ndarray:
    """``x`` where ``free`` is 1, and its surroundings blurred in where it is 0."""
    h, w = free.shape
    out = np.ones_like(x)
    for z in (240.0, 80.0, 24.0, 8.0, 2.5):
        k = 8 if z >= 24 else 1  # a wide blur does not need every pixel
        size = (max(w // k, 1), max(h // k, 1))
        f = cv2.resize(free, size, interpolation=cv2.INTER_AREA)
        xf = cv2.resize(x * free[..., None], size, interpolation=cv2.INTER_AREA)
        q = cv2.resize(cv2.GaussianBlur(f, (0, 0), z / k), (w, h))[..., None]
        near = cv2.resize(cv2.GaussianBlur(xf, (0, 0), z / k), (w, h)) / np.maximum(q, 1e-6)
        t = np.clip((q - 0.02) / 0.1, 0.0, 1.0) if z < 240 else (q > 1e-5)
        out = out * (1.0 - t) + near * t
    return np.where(free[..., None] > 0.5, x, out).astype(np.float32)


def change(b: np.ndarray, a: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """What turns picture ``a`` into ``b``: a multiply layer (darker) and a color-dodge layer (brighter), both 0..1.

    Both are a factor on what lies under them, as light is, so they also fit when that gets another color.
    """
    a, b = a + 3.0, b + 3.0
    return np.minimum(b / a, 1.0), 1.0 - np.minimum(a / b, 1.0)


def extract_thing(b: np.ndarray, a: np.ndarray, m: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """From the pictures with (b) and without (a) a thing and its mask: its own color, and what it does to the
    light around it (shadow, reflection) as ``change`` layers."""
    free = (cv2.dilate(m, np.ones((5, 5), np.uint8)) < 0.01).astype(np.float32)
    darker, brighter = (_fill(x, free) for x in change(b, a))
    behind = a * darker / np.maximum(1.0 - brighter, 1e-3)
    m3 = m[..., None]
    return np.clip((b - (1.0 - m3) * behind) / np.maximum(m3, 1e-3), 0.0, 255.0), darker, brighter


def bbox(a: np.ndarray, thresh: float = 0.015) -> tuple[int, int, int, int]:
    ys, xs = np.where(a > thresh)
    if not len(xs):
        return (0, 0, 0, 0)
    return (int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1)


def _find_cycle(before: dict[str, set[str]]) -> list[tuple[str, str]]:
    """Return edges (a, b) of one cycle in ``before`` (b in before[a] => b before a), or []."""
    left = {k: set(v) for k, v in before.items()}
    while True:
        free = [k for k, deps in left.items() if not (deps & left.keys())]
        if not free:
            break
        for k in free:
            del left[k]
    if not left:
        return []
    path = [min(left)]
    while True:
        nxt = min(left[path[-1]] & left.keys())
        if nxt in path:
            path = path[path.index(nxt):] + [nxt]
            return list(zip(path[1:], path))
        path.append(nxt)


def compute_order(
    keys: list[str],
    masks: dict[str, np.ndarray],
    depths: dict[str, np.ndarray],
    compat_fn: Callable[[str, str], bool],
    *,
    step: int = 4,
    eps: float = 0.15,
    thresh: int = 5,
) -> tuple[list[str], list[tuple[str, str]]]:
    """Compute back-to-front paint order and mutual-occlusion front-part pairs.

    Returns ``(order, front_pairs)`` where ``order`` contains option ids and
    ``f"{front}_over_{back}"`` extra front-part layer ids, and ``front_pairs``
    lists ``(front, back)`` for every pair that hides each other both ways.
    """
    M = {k: (masks[k][::step, ::step] > 0.5) for k in keys}
    Z = {k: depths[k][::step, ::step] for k in keys}

    after: dict[str, set[str]] = {k: set() for k in keys}
    shared: dict[frozenset[str], int] = {}
    front_pairs: list[tuple[str, str]] = []

    for i, a in enumerate(keys):
        for b in keys[i + 1:]:
            if not compat_fn(a, b):
                continue
            q = M[a] & M[b]
            if int(q.sum()) >= 6:
                diff = Z[a][q] - Z[b][q]
                a_behind = int((diff > eps).sum())
                b_behind = int((diff < -eps).sum())
                if a_behind > thresh and b_behind > thresh:
                    # Both hide parts of each other: put larger occluder on top, plus front-part layer
                    if a_behind >= b_behind:
                        after[a].add(b)
                        front_pairs.append((a, b))
                    else:
                        after[b].add(a)
                        front_pairs.append((b, a))
                    shared[frozenset((a, b))] = abs(a_behind - b_behind)
                elif a_behind > thresh:
                    after[a].add(b)
                    shared[frozenset((a, b))] = a_behind
                elif b_behind > thresh:
                    after[b].add(a)
                    shared[frozenset((a, b))] = b_behind

    before: dict[str, set[str]] = {k: {a for a in keys if k in after[a]} for k in keys}
    while cyc := _find_cycle(before):
        a, b = min(cyc, key=lambda p: shared.get(frozenset(p), 0))
        before[b].discard(a)

    front_by_back: dict[str, list[str]] = {}
    for front, back in front_pairs:
        front_by_back.setdefault(back, []).append(f"{front}_over_{back}")

    def median_depth(k: str) -> float:
        return -float(np.median(Z[k][M[k]])) if M[k].any() else 0.0

    remaining = dict.fromkeys(sorted(keys, key=median_depth))
    out: list[str] = []
    while remaining:
        k = next(x for x in remaining if not (before[x] & remaining.keys()))
        out.append(k)
        del remaining[k]
        out.extend(front_by_back.get(k, ()))
    return out, front_pairs


class _ViewReader:
    """Cached EXR reader for one job view."""

    def __init__(self, view_dir: Path):
        self.view_dir = view_dir

    @lru_cache(maxsize=48)
    def raw(self, name: str, pass_kind: str) -> np.ndarray:
        exr = self.view_dir / f"{name}.{pass_kind}.exr"
        arr = cv2.imread(str(exr), -1)
        if arr is None:
            raise FileNotFoundError(f"Missing render: {exr}")
        return arr[..., :3][..., ::-1].astype(np.float32)  # BGR -> RGB

    def mask(self, name: str) -> np.ndarray:
        return np.clip(self.raw(name, "M").mean(-1), 0.0, 1.0)

    def depth(self, name: str) -> np.ndarray:
        return self.raw(name, "D")[..., 0]


def _save_webp(path: Path, rgb: np.ndarray, alpha: np.ndarray | None, quality: int, alpha_quality: int = 85) -> None:
    rgb_u8 = np.clip(rgb + 0.5, 0, 255).astype(np.uint8)
    if alpha is None:
        Image.fromarray(rgb_u8, mode="RGB").save(path, quality=quality, method=6)
    else:
        a_u8 = np.clip(alpha * 255.0 + 0.5, 0, 255).astype(np.uint8)
        Image.fromarray(np.dstack([rgb_u8, a_u8]), mode="RGBA").save(
            path, quality=quality, alpha_quality=alpha_quality, method=6
        )


def _in_front(part_m: np.ndarray, part_d: np.ndarray, person_m: np.ndarray, person_d: np.ndarray) -> bool:
    """True when most of the part's overlap with the person is nearer; edge pixels have stray depths."""
    both = (part_m > 0.5) & (person_m > 0.5)
    near = int((part_d[both] < person_d[both] - 0.15).sum())
    return near > 5 and near * 2 > int(both.sum())


def _build_walk_sheets(
    plan: Plan,
    reader: _ViewReader,
    out_dir: Path,
    vid: str,
    masks: dict[str, np.ndarray],
    depths: dict[str, np.ndarray],
    w: int,
    h: int,
) -> dict[str, Any]:
    """Cut walk_00..walk_26 into person RGBA sheet + shadow multiply sheet and occlusion frames."""
    keeps = {o["id"] for o in plan.options if o["id"].startswith("keep_")}
    base_srgb = show(reader.raw(plan.base_name(keeps), "L"))
    part_oids = [oid for oid in plan.parts if not oid.startswith("keep_") and oid in masks]

    frames: list[tuple[np.ndarray, np.ndarray, np.ndarray]] = []
    nearer: dict[str, list[int]] = {}
    for i in range(WALK_FRAMES):
        name = f"walk_{i:02d}"
        w_l = show(reader.raw(name, "L"))
        w_m = reader.mask(name)
        w_d = reader.depth(name)
        color, darker, _ = extract_thing(w_l, base_srgb, w_m)
        frames.append((color, w_m, darker))
        for oid in part_oids:
            if _in_front(masks[oid], depths[oid], w_m, w_d):
                nearer.setdefault(oid, []).append(i)

    max_alpha = np.max([m for _, m, _ in frames], axis=0)
    max_shade = np.max([(1.0 - d).max(-1) for _, _, d in frames], axis=0)
    bx0, by0, bx1, by1 = bbox(np.maximum(max_alpha > 0.015, max_shade > 0.012).astype(np.float32), 0.5)
    if bx1 - bx0 < 2 or by1 - by0 < 2:
        raise ValueError("Walk person is not visible in view")
    pad = 4
    bx0, by0 = max(0, bx0 - pad), max(0, by0 - pad)
    bx1, by1 = min(w, bx1 + pad), min(h, by1 + pad)

    cols = 6
    rows = math.ceil(WALK_FRAMES / cols)
    s = min(0.55, 4096.0 / max(1, cols * (bx1 - bx0)), 4096.0 / max(1, rows * (by1 - by0)))
    cw = max(1, round((bx1 - bx0) * s))
    ch = max(1, round((by1 - by0) * s))

    person_sheet = np.zeros((rows * ch, cols * cw, 4), np.float32)
    shadow_sheet = np.full((rows * ch, cols * cw, 3), 255.0, np.float32)
    for i, (color, alpha, darker) in enumerate(frames):
        r, c_idx = divmod(i, cols)
        y0, y1 = r * ch, (r + 1) * ch
        x0, x1 = c_idx * cw, (c_idx + 1) * cw
        premult = np.dstack([color * alpha[..., None], alpha * 255.0])[by0:by1, bx0:bx1]
        person_sheet[y0:y1, x0:x1] = cv2.resize(premult, (cw, ch), interpolation=cv2.INTER_AREA)
        shadow_crop = (darker[by0:by1, bx0:bx1] * 255.0).astype(np.float32)
        shadow_sheet[y0:y1, x0:x1] = cv2.resize(shadow_crop, (cw, ch), interpolation=cv2.INTER_AREA)

    a_norm = person_sheet[..., 3:4] / 255.0
    person_rgb = person_sheet[..., :3] / np.maximum(a_norm, 1e-3)
    _save_webp(out_dir / "walk.webp", person_rgb, a_norm[..., 0], 75, 85)
    _save_webp(out_dir / "walk_shadow.webp", shadow_sheet, None, CHANGE_QUALITY)
    return {
        "view": vid,
        "box": [bx0, by0, bx1, by1],
        "frames": WALK_FRAMES,
        "columns": cols,
        "sheet": "walk.webp",
        "shadow": "walk_shadow.webp",
        "nearer": nearer,
    }


def _remove_walk_sheets(img_dir: Path, walk_meta: dict[str, Any] | None = None) -> None:
    names = {"walk.webp", "walk_shadow.webp"}
    if isinstance(walk_meta, dict):
        for key in ("sheet", "shadow"):
            val = walk_meta.get(key)
            if isinstance(val, str) and val:
                names.add(val)
    for name in names:
        p = img_dir / name
        if p.is_file():
            p.unlink()


def build_layers(job_dir: Path, view_filter: set[str] | None = None) -> dict[str, Any]:
    """Process EXRs in ``job_dir/gen/`` into ``site/img/`` WebP layers and ``site/boxes.json``."""
    room = json.loads((job_dir / "room.json").read_text(encoding="utf-8"))
    design = json.loads((job_dir / "design.json").read_text(encoding="utf-8"))
    plan = Plan(room, design)
    engine_dir = job_dir if (job_dir / "render.py").is_file() else Path(__file__).resolve().parent
    spp = int(os.environ.get("SPP", 64))
    pct = int(os.environ.get("PCT", 100))

    targets = [("view", v["id"]) for v in design.get("views", [])] + [
        ("stop", s["id"]) for s in design.get("stops", [])
    ]
    if view_filter is not None:
        targets = [t for t in targets if t[1] in view_filter]

    boxes_path = job_dir / "site" / "boxes.json"
    boxes: dict[str, Any] = {"views": {}}
    if view_filter is not None and boxes_path.exists():
        boxes = json.loads(boxes_path.read_text(encoding="utf-8"))
    boxes["LIGHTS"] = plan.lights
    # Room things some option removes: a layer that is on while its expression holds
    boxes["KEEP"] = {o["id"]: o["needs"] for o in plan.options if o["id"].startswith("keep_")}

    def stale_walk_jobs(vid: str) -> list[Any]:
        walk_jobs = [
            j for j in plan_jobs(room, design, engine_dir, spp=spp, pct=pct, view_filter={vid})
            if j.walk_frame is not None
        ]
        return pending_jobs(job_dir, walk_jobs)

    for vkind, vid in targets:
        gen_dir = job_dir / "gen" / vid
        out_dir = job_dir / "site" / "img" / vid
        out_dir.mkdir(parents=True, exist_ok=True)
        for old in out_dir.glob("*.webp"):
            old.unlink()

        q = WEBP_QUALITY[vkind]
        reader = _ViewReader(gen_dir)
        room_lin = reader.raw("room", "L")
        h, w = room_lin.shape[:2]
        layers_meta: dict[str, list[int]] = {}
        # Back to front: [layer, how it is laid on, options that must all be on]. compose(), the page and its check
        # all read this list; with a light on they take "<layer>-lit" where there is one.
        stack: list[tuple[str, str, list[str]]] = []

        def save(name: str, rgb: np.ndarray, alpha: np.ndarray | None, b: tuple[int, int, int, int], q: int = q) -> None:
            x0, y0, x1, y1 = b
            _save_webp(out_dir / f"{name}.webp", rgb[y0:y1, x0:x1], None if alpha is None else alpha[y0:y1, x0:x1], q)
            layers_meta[name] = list(b)

        def add_over(name: str, ids: list[str], pics: list[np.ndarray], alpha: np.ndarray) -> None:
            """The thing itself; ``pics`` is by day and, if there is one, with the lights on."""
            b = bbox(alpha)
            if b[2] - b[0] >= 2 and alpha.sum() >= 10:
                for end, rgb in zip(("", "-lit"), pics):
                    save(name + end, rgb, alpha, b)
                stack.append((name, "over", ids))

        def add_change(name: str, ids: list[str], pics: list[tuple[np.ndarray, np.ndarray]], where: Any = 1.0) -> None:
            """What it does to the light on the rest, inside ``where``."""
            for kind, how, i in (("", "multiply", 0), ("_up", "color-dodge", 1)):
                # shown as the size of the change: 0 is none
                size = [((1.0 - p[0]) if i == 0 else p[1]) * where for p in pics]
                top = np.max([x.max(-1) for x in size], axis=0)
                b = bbox(top, 0.012)
                if b[2] - b[0] >= 4 and (top > 0.02).sum() >= 100:
                    for end, x in zip(("", "-lit"), size):
                        save(name + kind + end, 255.0 * ((1.0 - x) if i == 0 else x), None, b, CHANGE_QUALITY)
                    stack.append((name + kind, how, ids))

        has_lit = bool(plan.lights)
        stack.append(("room", "over", []))
        for end, k in (("", 1.0), ("-lit", DIM))[:1 + has_lit]:
            save("room" + end, show(room_lin * k), None, (0, 0, w, h))

        fin_masks = {fid: reader.mask(f"fin_{fid}") for fid in plan.fins}
        for fid in plan.fins:
            fin_lin = reader.raw(f"fin_{fid}", "L")
            add_over(f"fin_{fid}", [fid], [show(fin_lin * k) for k in (1.0, DIM)[:1 + has_lit]], fin_masks[fid])

        # Light on walls and floor, all of it before the new things: what each finish throws on the rest, the lights,
        # and the shadows. A shadow belongs to the wall it was drawn on, not to a neighbor in front of that wall.
        n_over = len(stack)
        for fid in plan.fins:
            fin_lin = reader.raw(f"fin_{fid}", "L")
            add_change(f"bounce_{fid}", [fid],
                       [change(show(fin_lin * k), show(room_lin * k)) for k in (1.0, DIM)[:1 + has_lit]],
                       (fin_masks[fid] < 0.01)[..., None])
        for lid in plan.lights:
            a = reader.raw(plan.base_name(plan.near(lid, True)), "L") * DIM
            add_change(f"U_{lid}", [lid], [change(show(a + reader.raw(f"U_{lid}", "U")), show(a))])
        # Part options: the thing itself, and what it does to the light around it
        masks: dict[str, np.ndarray] = {}
        depths: dict[str, np.ndarray] = {}
        colors: dict[str, list[np.ndarray]] = {}
        shades: dict[str, list[tuple[np.ndarray, np.ndarray]]] = {}
        for oid in plan.parts:
            near_l = reader.raw(plan.base_name(plan.near(oid)), "L")
            m = masks[oid] = reader.mask(f"opt_{oid}")
            depths[oid] = reader.depth(f"opt_{oid}")
            with_l = reader.raw(f"opt_{oid}", "L")
            color, *shade = extract_thing(show(with_l), show(near_l), m)
            colors[oid], shades[oid] = [color], [tuple(shade)]
            if has_lit:
                # Dimmed from the render itself: a picture that is already clipped at white would turn gray
                with_l = reader.raw(plan.dimmed_name(oid), "L")
                near_l = reader.raw(plan.base_name(plan.near(oid, True)), "L")
                color, *shade = extract_thing(show(with_l * DIM), show(near_l * DIM), m)
                if plan.lit_ids(oid):
                    # Only its own color: what it does to the walls is a shadow in the room's light, and the
                    # light's own layer goes over that
                    lit = show(reader.raw(f"opt_{oid}", "lit"))
                    color = extract_thing(lit, lit, m)[0]
                colors[oid].append(color)
                shades[oid].append(tuple(shade))
            add_change(f"shade_{oid}", [oid], shades[oid])
        # Darker first: a color that is once brightened to white does not come back
        stack[n_over:] = sorted(stack[n_over:], key=lambda e: e[1] != "multiply")

        order, front_pairs = compute_order(
            [oid for oid in plan.parts if masks[oid].sum() >= 10],
            masks, depths, lambda a, b: can_be_together(plan.design, a, b),
        )
        fronts = {f"{f}_over_{b}": (f, b) for f, b in front_pairs}
        for key in order:
            if key in fronts:
                front, back = fronts[key]
                part = (masks[back] > 0.5) & (depths[front] < depths[back] - 0.15)
                add_over(key, [front, back], colors[front], masks[front] * part)
                continue
            add_over(f"opt_{key}", [key], colors[key], masks[key])
            for oid in plan.parts:  # on what is `near`, and so was in the picture, a shadow does lie on top
                if key in plan.near(oid):
                    add_change(f"shade_{oid}_on_{key}", [oid, key], shades[oid],
                               (masks[key] * (1.0 - masks[oid]))[..., None])

        boxes["views"][vid] = {"size": [w, h], "layers": layers_meta, "stack": stack}

        wcfg = design.get("walk")
        if wcfg is not None and wcfg["view"] == vid:
            stale_walk = stale_walk_jobs(vid)
            if stale_walk:
                boxes.pop("walk", None)
                _remove_walk_sheets(out_dir)
                print(f"{vid}: walk layers skipped ({len(stale_walk)} missing or stale walk renders)", flush=True)
            else:
                try:
                    boxes["walk"] = _build_walk_sheets(plan, reader, out_dir, vid, masks, depths, w, h)
                    print(f"{vid}: walk sheets cut ({boxes['walk']['box']}, nearer={list(boxes['walk']['nearer'])})", flush=True)
                except Exception as exc:
                    boxes.pop("walk", None)
                    _remove_walk_sheets(out_dir)
                    print(f"{vid}: walk layers skipped ({exc})", flush=True)
        elif wcfg is None:
            boxes.pop("walk", None)

        mb = sum(p.stat().st_size for p in out_dir.glob("*.webp")) / 1e6
        print(f"{vid}: {len(layers_meta)} layers ({mb:.2f} MB), order={order}", flush=True)

    wcfg = design.get("walk")
    old_walk = boxes.get("walk")
    if isinstance(old_walk, dict):
        old_vid = old_walk.get("view")
        if wcfg is None or wcfg["view"] != old_vid or (
            old_vid not in {vid for _, vid in targets} and stale_walk_jobs(wcfg["view"])
        ):
            boxes.pop("walk", None)
            if isinstance(old_vid, str):
                _remove_walk_sheets(job_dir / "site" / "img" / old_vid, old_walk)
    elif wcfg is None:
        boxes.pop("walk", None)

    (job_dir / "site").mkdir(parents=True, exist_ok=True)
    boxes_path.write_text(json.dumps(boxes, indent=2), encoding="utf-8")
    return boxes


def _load_webp(path: Path) -> tuple[np.ndarray, np.ndarray | None]:
    im = Image.open(path)
    arr = np.asarray(im, np.float32)
    if arr.ndim == 3 and arr.shape[2] == 4:
        return arr[..., :3], arr[..., 3:4] / 255.0
    return arr[..., :3], None


def shown_layers(boxes: dict[str, Any], view: str, on: set[str]) -> list[tuple[str, str]]:
    """(layer, how) from back to front for the options in ``on``."""
    v = boxes["views"][view]
    lit = bool(on & set(boxes["LIGHTS"]))
    out = []
    for name, how, ids in v["stack"]:
        if on.issuperset(ids):
            out.append((f"{name}-lit" if lit and f"{name}-lit" in v["layers"] else name, how))
    return out


def compose(view: str, ids: Iterable[str], job_dir: Path | str = ".") -> np.ndarray:
    """Composite WebP layers for ``view`` and option selection ``ids`` in numpy, matching the page."""
    job_path = Path(job_dir)
    boxes = json.loads((job_path / "site" / "boxes.json").read_text(encoding="utf-8"))
    room = json.loads((job_path / "room.json").read_text(encoding="utf-8"))
    design, _ = split_removable(json.loads((job_path / "design.json").read_text(encoding="utf-8")), room)
    on = selected(design, [*ids, *boxes["KEEP"]])

    w, h = boxes["views"][view]["size"]
    im = np.zeros((h, w, 3), np.float32)
    for name, how in shown_layers(boxes, view, on):
        x0, y0, x1, y1 = boxes["views"][view]["layers"][name]
        c, a = _load_webp(job_path / "site" / "img" / view / f"{name}.webp")
        under = im[y0:y1, x0:x1]
        if how == "multiply":
            im[y0:y1, x0:x1] = under * c / 255.0
        elif how == "color-dodge":
            im[y0:y1, x0:x1] = np.minimum(under / np.maximum(1.0 - c / 255.0, 1e-3), 255.0)
        else:
            a = 1.0 if a is None else a
            im[y0:y1, x0:x1] = under * (1.0 - a) + c * a
    return np.clip(im + 0.5, 0, 255).astype(np.uint8)


if __name__ == "__main__":
    jdir = Path.cwd()
    views = set(sys.argv[1:]) if len(sys.argv) > 1 else None
    build_layers(jdir, views)
