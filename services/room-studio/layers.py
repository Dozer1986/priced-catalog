# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "pillow", "opencv-python-headless==4.11.0.86"]
# ///
"""Cut EXR renders into WebP layers + boxes.json, compute depth order, and compose."""
from __future__ import annotations

import json
import os
import sys
from functools import lru_cache
from pathlib import Path
from typing import Any, Callable, Iterable

os.environ["OPENCV_IO_ENABLE_OPENEXR"] = "1"

import cv2
import numpy as np
from PIL import Image

from jobs import option_is_finish, option_is_light
from schema import can_be_together, selected, validate_design

EXP = 1.12
DIM = 0.62
DARK = DIM ** (1.0 / 2.4)
WEBP_QUALITY = {"view": 85, "stop": 72}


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


def extract_thing(b: np.ndarray, a: np.ndarray, m: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Extract foreground color and alpha (including cast shadow) from with/without renders."""
    free = (cv2.dilate(m, np.ones((5, 5), np.uint8)) < 0.01).astype(np.float32)
    s = np.ones_like(m)
    for z in (24.0, 8.0, 2.5):
        q = cv2.GaussianBlur(free, (0, 0), z)
        gb = cv2.GaussianBlur((b.mean(-1) * free).astype(np.float32), (0, 0), z)
        ga = cv2.GaussianBlur((a.mean(-1) * free).astype(np.float32), (0, 0), z)
        s = np.where(q > 0.02, gb / np.maximum(ga, 1e-3), s)
    s = np.clip((s - 0.015) / 0.965, 0.0, 1.0)
    k = (1.0 - m) * s
    al = 1.0 - k
    w = np.maximum((m > 0.0).astype(np.float32), np.clip(al / 0.2, 0.0, 1.0))
    col = (b - k[..., None] * a) / np.maximum(al, 1e-3)[..., None] * w[..., None]
    return np.clip(col, 0.0, 255.0), np.clip(al, 0.0, 1.0)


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
    alphas: dict[str, np.ndarray] | None = None,
    near_map: dict[str, set[str]] | None = None,
    step: int = 4,
    eps: float = 0.15,
    thresh: int = 5,
) -> tuple[list[str], list[tuple[str, str]]]:
    """Compute back-to-front paint order and mutual-occlusion front-part pairs.

    Returns ``(order, front_pairs)`` where ``order`` contains option ids and
    ``f"{front}_over_{back}"`` extra front-part layer ids, and ``front_pairs``
    lists ``(front, back)`` for every pair that hides each other both ways.
    """
    near_map = near_map or {}
    M = {k: (masks[k][::step, ::step] > 0.5) for k in keys}
    Z = {k: depths[k][::step, ::step] for k in keys}
    A = {k: (alphas[k][::step, ::step] > 0.06) for k in keys} if alphas else {}

    after: dict[str, set[str]] = {k: set() for k in keys}
    soft: dict[str, set[str]] = {k: set() for k in keys}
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
            else:
                for x, y in ((a, b), (b, a)):
                    if x in near_map.get(y, ()):
                        after[x].add(y)
                    elif alphas and int((A[x] & M[y]).sum()) > 8 and y not in near_map.get(x, ()):
                        soft[y].add(x)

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
        k = next((x for x in remaining if not ((before[x] | soft[x]) & remaining.keys())), None)
        if k is None:
            k = next(x for x in remaining if not (before[x] & remaining.keys()))
        out.append(k)
        del remaining[k]
        out.extend(front_by_back.get(k, ()))
    return out, front_pairs


class _ViewReader:
    """Cached EXR reader with crop-stitching for one job view."""

    def __init__(self, job_dir: Path, view_id: str, opt_near: dict[str, tuple[str, ...]], light_ids: list[str]):
        self.view_dir = job_dir / "gen" / view_id
        self.opt_near = opt_near
        self.light_ids = light_ids

    def room_lit(self) -> np.ndarray:
        base = self.raw("room", "L") * DIM
        for lid in self.light_ids:
            u_exr = self.view_dir / f"U_{lid}.U.exr"
            if u_exr.exists():
                base = base + self.raw(f"U_{lid}", "U")
        return base

    @lru_cache(maxsize=48)
    def raw(self, name: str, pass_kind: str) -> np.ndarray:
        exr = self.view_dir / f"{name}.{pass_kind}.exr"
        arr = cv2.imread(str(exr), -1)
        if arr is None:
            raise FileNotFoundError(f"Missing render: {exr}")
        rgb = arr[..., :3][..., ::-1].astype(np.float32)  # BGR -> RGB

        crop_file = self.view_dir / f"{name}.{pass_kind}.json"
        if not crop_file.exists():
            return rgb

        x0, y0, x1, y1, w, h = json.loads(crop_file.read_text(encoding="utf-8"))
        if rgb.shape[:2] == (h, w) and (x0, y0, x1, y1) != (0, 0, w, h):
            return rgb
        oid = name.split("_", 1)[1] if name.startswith("opt_") else ""
        ctx = self.opt_near.get(oid, ())
        base_name = f"ctx_{'+'.join(ctx)}" if ctx else "room"
        if base_name == "room" and pass_kind == "lit":
            base = self.room_lit().copy()
        else:
            base = self.raw(base_name, pass_kind).copy()
        hh, ww = rgb.shape[:2]

        def ramp(n: int, lo: bool, hi: bool) -> np.ndarray:
            a = np.ones(n, np.float32) if lo else np.minimum(1.0, (np.arange(n, dtype=np.float32) + 1.0) / 40.0)
            b = np.ones(n, np.float32) if hi else np.minimum(1.0, (n - np.arange(n, dtype=np.float32)) / 40.0)
            return np.minimum(a, b)

        g = np.clip(np.minimum(ramp(hh, y0 == 0, y1 == h)[:, None], ramp(ww, x0 == 0, x1 == w)[None, :]), 0.0, 1.0)[
            ..., None
        ]
        yy1, xx1 = min(y0 + hh, h), min(x0 + ww, w)
        rgb = rgb[: yy1 - y0, : xx1 - x0]
        g = g[: yy1 - y0, : xx1 - x0]
        base[y0:yy1, x0:xx1] = base[y0:yy1, x0:xx1] * (1.0 - g) + rgb * g
        return base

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


def _white_ratio(reader: _ViewReader, fin_ids: list[str]) -> np.ndarray | float:
    """Brightness ratio of light finishes vs bare wall so LED glow fits any finish."""
    if not fin_ids:
        return 1.0
    room_l = np.maximum(reader.raw("room", "L"), 1e-4)
    ratio = np.ones_like(room_l)
    for fid in fin_ids:
        m = reader.mask(f"fin_{fid}")
        if (m > 0.99).sum() < 20:
            continue
        q = reader.raw(f"fin_{fid}", "L") / room_l
        c = np.median(q[m > 0.99], axis=0)
        ratio = np.where((m > 0.5)[..., None], 1.0 + (c - 1.0) * m[..., None], ratio)
    return ratio


def build_layers(job_dir: Path, view_filter: set[str] | None = None) -> dict[str, Any]:
    """Process EXRs in ``job_dir/gen/`` into ``site/img/`` WebP layers and ``site/boxes.json``."""
    room = json.loads((job_dir / "room.json").read_text(encoding="utf-8"))
    design = json.loads((job_dir / "design.json").read_text(encoding="utf-8"))
    validate_design(design, room)

    options = design.get("options", [])
    by_id = {o["id"]: o for o in options}
    fin_opts = [o for o in options if option_is_finish(o)]
    light_opts = [o for o in options if option_is_light(o)]
    part_opts = [o for o in options if o.get("parts")]

    opt_near = {o["id"]: tuple(sorted(o.get("near") or ())) for o in options}
    near_map = {o["id"]: set(o.get("near") or ()) for o in options}

    targets = [("view", v["id"], v["size"]) for v in design.get("views", [])] + [
        ("stop", s["id"], s.get("size", [2048, 1024])) for s in design.get("stops", [])
    ]
    if view_filter is not None:
        targets = [t for t in targets if t[1] in view_filter]

    boxes_path = job_dir / "site" / "boxes.json"
    if boxes_path.exists():
        boxes = json.loads(boxes_path.read_text(encoding="utf-8"))
    else:
        boxes = {}

    boxes["DARK"] = round(DARK, 5)
    boxes["FIN"] = [o["id"] for o in fin_opts]
    boxes["LIGHTS"] = [o["id"] for o in light_opts]
    boxes.setdefault("ORDER", {})
    boxes.setdefault("FRONT", {})
    boxes.setdefault("views", {})

    for vkind, vid, vsize in targets:
        gen_dir = job_dir / "gen" / vid
        if not gen_dir.exists():
            continue

        out_dir = job_dir / "site" / "img" / vid
        out_dir.mkdir(parents=True, exist_ok=True)
        for old in out_dir.glob("*.webp"):
            old.unlink()

        q = WEBP_QUALITY[vkind]
        reader = _ViewReader(job_dir, vid, opt_near, [lo["id"] for lo in light_opts])
        layers_meta: dict[str, list[int]] = {}

        # Base room (and dimmed -lit base when design has light options)
        room_lin = reader.raw("room", "L")
        room_rgb = show(room_lin)
        h, w = room_rgb.shape[:2]
        _save_webp(out_dir / "room.webp", room_rgb, None, q)
        layers_meta["room"] = [0, 0, w, h]
        if light_opts:
            _save_webp(out_dir / "room-lit.webp", show(room_lin * DIM), None, q)
            layers_meta["room-lit"] = [0, 0, w, h]

        # Finishes (and dimmed -lit finish; capture indirect bounce/reflections on room fixtures)
        for fo in fin_opts:
            fid = fo["id"]
            m = reader.mask(f"fin_{fid}")
            fin_lin = reader.raw(f"fin_{fid}", "L")
            fin_rgb = show(fin_lin)
            bounce = np.clip((np.abs(fin_rgb - room_rgb).max(-1) - 4.0) / 6.0, 0.0, 1.0)
            m_eff = np.maximum(m, bounce)
            b = bbox(m_eff)
            if b[2] - b[0] >= 4 and m_eff.sum() >= 30:
                x0, y0, x1, y1 = b
                _save_webp(out_dir / f"fin_{fid}.webp", fin_rgb[y0:y1, x0:x1], m_eff[y0:y1, x0:x1], q)
                layers_meta[f"fin_{fid}"] = list(b)
                if light_opts:
                    _save_webp(out_dir / f"fin_{fid}-lit.webp", show(fin_lin * DIM)[y0:y1, x0:x1], m_eff[y0:y1, x0:x1], q)
                    layers_meta[f"fin_{fid}-lit"] = list(b)

        # LED Glow layers
        wr = _white_ratio(reader, [fo["id"] for fo in fin_opts])
        for lo in light_opts:
            lid = lo["id"]
            ctx = opt_near[lid]
            base_name = f"ctx_{'+'.join(ctx)}" if ctx else "room"
            a_lin = reader.raw(base_name, "L") * DIM
            b_lin = a_lin + reader.raw(f"U_{lid}", "U")
            d1 = 1.0 - (258.0 - show(b_lin)) / np.maximum(258.0 - show(a_lin), 1e-3)
            if isinstance(wr, np.ndarray):
                d2 = 1.0 - (258.0 - show(b_lin * wr)) / np.maximum(258.0 - show(a_lin * wr), 1e-3)
                glow = np.clip((d1 + d2) * 0.5, 0.0, 1.0) * 255.0
            else:
                glow = np.clip(d1, 0.0, 1.0) * 255.0
            b = bbox(glow.max(-1), 4.0)
            if b[2] - b[0] >= 4:
                x0, y0, x1, y1 = b
                _save_webp(out_dir / f"U_{lid}.webp", glow[y0:y1, x0:x1], None, q)
                layers_meta[f"U_{lid}"] = list(b)

        # Part options: extract color + shadow alpha (unlit and lit)
        masks: dict[str, np.ndarray] = {}
        depths: dict[str, np.ndarray] = {}
        alphas: dict[str, np.ndarray] = {}
        extracted: dict[tuple[str, bool], tuple[np.ndarray, np.ndarray]] = {}

        for po in part_opts:
            oid = po["id"]
            ctx = opt_near[oid]
            base_name = f"ctx_{'+'.join(ctx)}" if ctx else "room"
            m = reader.mask(f"opt_{oid}")
            d = reader.depth(f"opt_{oid}")
            c_day, a_day = extract_thing(show(reader.raw(f"opt_{oid}", "L")), show(reader.raw(base_name, "L")), m)
            masks[oid] = m
            depths[oid] = d
            alphas[oid] = a_day
            extracted[(oid, False)] = (c_day, a_day)

            b = bbox(a_day)
            if b[2] - b[0] >= 4 and a_day.sum() >= 30:
                x0, y0, x1, y1 = b
                _save_webp(out_dir / f"opt_{oid}.webp", c_day[y0:y1, x0:x1], a_day[y0:y1, x0:x1], q)
                layers_meta[f"opt_{oid}"] = list(b)

            lit_exr = gen_dir / f"opt_{oid}.lit.exr"
            if lit_exr.exists():
                compat_lights = [lo for lo in light_opts if can_be_together(design, oid, lo["id"])]
                if ctx:
                    base_lit = reader.raw(base_name, "lit")
                else:
                    light_ctx = tuple(sorted({
                        nid for lo in compat_lights for nid in opt_near[lo["id"]]
                    } - {oid}))
                    if light_ctx and (gen_dir / f"ctx_{'+'.join(light_ctx)}.lit.exr").exists():
                        base_lit = reader.raw(f"ctx_{'+'.join(light_ctx)}", "lit")
                    else:
                        base_lit = reader.raw("room", "L") * DIM
                        for lo in compat_lights:
                            base_lit = base_lit + reader.raw(f"U_{lo['id']}", "U")
                c_lit, a_lit = extract_thing(show(reader.raw(f"opt_{oid}", "lit")), show(base_lit), m)
                extracted[(oid, True)] = (c_lit, a_lit)
                b_lit = bbox(a_lit)
                if b_lit[2] - b_lit[0] >= 4 and a_lit.sum() >= 30:
                    x0, y0, x1, y1 = b_lit
                    _save_webp(out_dir / f"opt_{oid}-lit.webp", c_lit[y0:y1, x0:x1], a_lit[y0:y1, x0:x1], q)
                    layers_meta[f"opt_{oid}-lit"] = list(b_lit)

        # Depth ordering for visible part options
        vis_opts = [po["id"] for po in part_opts if f"opt_{po['id']}" in layers_meta]
        order, front_pairs = compute_order(
            vis_opts,
            masks,
            depths,
            lambda a, b: can_be_together(design, a, b),
            alphas=alphas,
            near_map=near_map,
        )

        # Build front-part layers for cyclic / mutual-occlusion pairs
        for front, back in front_pairs:
            fkey = f"{front}_over_{back}"
            boxes["FRONT"][fkey] = [front, back]
            front_mask = (masks[back] > 0.5) & (depths[front] < depths[back] - 0.15)
            for is_lit in (False, True):
                if (front, is_lit) not in extracted:
                    continue
                c, a = extracted[(front, is_lit)]
                fa = a * front_mask.astype(np.float32)
                bf = bbox(fa)
                if bf[2] - bf[0] >= 2 and fa.sum() >= 10:
                    x0, y0, x1, y1 = bf
                    lname = f"{fkey}-lit" if is_lit else fkey
                    _save_webp(out_dir / f"{lname}.webp", c[y0:y1, x0:x1], fa[y0:y1, x0:x1], q)
                    layers_meta[lname] = list(bf)

        boxes["ORDER"][vid] = order
        boxes["views"][vid] = {"size": [w, h], "layers": layers_meta}
        mb = sum(p.stat().st_size for p in out_dir.glob("*.webp")) / 1e6
        print(f"{vid}: {len(layers_meta)} layers ({mb:.2f} MB), order={order}", flush=True)

    (job_dir / "site").mkdir(parents=True, exist_ok=True)
    boxes_path.write_text(json.dumps(boxes, indent=2), encoding="utf-8")
    return boxes


def _load_webp(path: Path) -> tuple[np.ndarray, np.ndarray | None]:
    im = Image.open(path)
    arr = np.asarray(im, np.float32)
    if arr.ndim == 3 and arr.shape[2] == 4:
        return arr[..., :3], arr[..., 3:4] / 255.0
    return arr[..., :3], None


def compose(view: str, ids: Iterable[str], job_dir: Path | str = ".") -> np.ndarray:
    """Composite WebP layers for ``view`` and option selection ``ids`` in numpy, matching the page."""
    job_path = Path(job_dir)
    boxes = json.loads((job_path / "site" / "boxes.json").read_text(encoding="utf-8"))
    design = json.loads((job_path / "design.json").read_text(encoding="utf-8"))
    on = selected(design, ids)

    img_dir = job_path / "site" / "img" / view
    vinfo = boxes["views"][view]
    layers_meta = vinfo["layers"]
    light_ids = set(boxes.get("LIGHTS", []))
    lit = bool(on & light_ids)
    dark = float(boxes["DARK"])

    room_lname = "room-lit" if (lit and "room-lit" in layers_meta) else "room"
    im, _ = _load_webp(img_dir / f"{room_lname}.webp")
    im = im.copy()
    if lit and room_lname == "room":
        im *= dark

    # 1. Wall / floor finishes
    for fid in boxes.get("FIN", []):
        base_key = f"fin_{fid}"
        key = f"{base_key}-lit" if (lit and f"{base_key}-lit" in layers_meta) else base_key
        if fid in on and key in layers_meta:
            x0, y0, x1, y1 = layers_meta[key]
            c, a = _load_webp(img_dir / f"{key}.webp")
            if lit and key == base_key:
                c = c * dark
            im[y0:y1, x0:x1] = im[y0:y1, x0:x1] * (1.0 - a) + c * a

    # 2. LED strip screen blend
    if lit:
        for lid in sorted(on & light_ids):
            ukey = f"U_{lid}"
            if ukey in layers_meta:
                x0, y0, x1, y1 = layers_meta[ukey]
                g, _ = _load_webp(img_dir / f"{ukey}.webp")
                im[y0:y1, x0:x1] = 255.0 - (255.0 - im[y0:y1, x0:x1]) * (1.0 - g / 255.0)

    # 3. Objects & front-part layers in paint order
    front_map = boxes.get("FRONT", {})
    for key in boxes["ORDER"][view]:
        if key in front_map:
            front, back = front_map[key]
            if not (front in on and back in on):
                continue
            base_lname = key
        else:
            if key not in on:
                continue
            base_lname = f"opt_{key}"

        lit_lname = f"{base_lname}-lit"
        if lit and lit_lname in layers_meta:
            lname = lit_lname
            scale = 1.0
        elif base_lname in layers_meta:
            lname = base_lname
            scale = dark if lit else 1.0
        else:
            continue

        x0, y0, x1, y1 = layers_meta[lname]
        c, a = _load_webp(img_dir / f"{lname}.webp")
        im[y0:y1, x0:x1] = im[y0:y1, x0:x1] * (1.0 - a) + (c * scale) * a

    return np.clip(im + 0.5, 0, 255).astype(np.uint8)


if __name__ == "__main__":
    jdir = Path.cwd()
    views = set(sys.argv[1:]) if len(sys.argv) > 1 else None
    build_layers(jdir, views)
