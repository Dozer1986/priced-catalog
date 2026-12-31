"""Build self-contained site/index.html from room.json, design.json, prices.json, and site/boxes.json."""
from __future__ import annotations

import argparse
import ast
import base64
import html
import json
import math
import re
import sys
from pathlib import Path
from typing import Any

from PIL import Image

from jobs import DIM
from price import load_prices, option_days, option_price, quote, untaped_options
from schema import WALK_FPS, parse_expr, selected, split_removable, to_css, validate_design, validate_room

HERE = Path(__file__).resolve().parent
FONTS_DIR = HERE / "fonts"

LOGO_SVG = (
    '<svg viewBox="0 0 32 32" aria-hidden="true">'
    '<rect width="32" height="32" rx="4" fill="#1f3d45"/>'
    '<rect x="3" y="15" width="26" height="2" fill="#f4f0e8"/>'
    '<rect x="19" y="8" width="4" height="16" fill="#e0a03c" stroke="#f4f0e8" stroke-width="1"/>'
    '</svg>'
)


def _slug(s: str) -> str:
    return re.sub(r"[^a-zA-Z0-9_]+", "_", s).strip("_") or "group"


def _fmt_num(x: float) -> str:
    s = f"{x:.6f}".rstrip("0").rstrip(".")
    return s or "0"


def _b64(path: Path) -> str:
    return base64.b64encode(path.read_bytes()).decode("ascii")


def font_css() -> str:
    specs = [
        ("Archivo", "archivo-normal-400_800-latin.woff2", "400 800"),
        ("Source Sans 3", "source-sans-3-normal-400_700-latin.woff2", "400 700"),
        ("Chakra Petch", "chakra-petch-normal-700-latin.woff2", "700"),
    ]
    out = []
    for name, fname, weight in specs:
        fpath = FONTS_DIR / fname
        if fpath.exists():
            out.append(
                f'@font-face{{font-family:"{name}";src:url(data:font/woff2;base64,{_b64(fpath)}) format("woff2");'
                f'font-weight:{weight};font-display:swap}}'
            )
    return "".join(out)


def build_effective_helpers(full_design: dict[str, Any]):
    """Build recursive boolean expressions and CSS selectors for options (and keep_*)."""
    by_id = {o["id"]: o for o in full_design["options"]}
    memo_active: dict[str, str] = {}
    memo_needs: dict[str, str] = {}

    def expand_ast(node: ast.AST) -> str:
        if isinstance(node, ast.Expression):
            return expand_ast(node.body)
        if isinstance(node, ast.Name):
            return active_expr(node.id)
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
            return f"(not ({expand_ast(node.operand)}))"
        if isinstance(node, ast.BoolOp):
            op = " and " if isinstance(node.op, ast.And) else " or "
            return "(" + op.join(expand_ast(v) for v in node.values) + ")"
        raise ValueError(f"Unsupported AST node: {type(node).__name__}")

    def needs_expr(oid: str) -> str | None:
        if oid in memo_needs:
            return memo_needs[oid]
        raw = by_id[oid].get("needs")
        if not raw:
            return None
        res = expand_ast(parse_expr(raw))
        memo_needs[oid] = res
        return res

    def active_expr(oid: str) -> str:
        if oid in memo_active:
            return memo_active[oid]
        n_expr = needs_expr(oid)
        if oid.startswith("keep_"):
            res = n_expr if n_expr else oid
        elif n_expr:
            res = f"({oid} and ({n_expr}))"
        else:
            res = oid
        memo_active[oid] = res
        return res

    def effective_css(oid: str) -> str:
        return to_css(active_expr(oid))

    def needs_css(oid: str) -> str | None:
        n_expr = needs_expr(oid)
        return to_css(n_expr) if n_expr else None

    return active_expr, effective_css, needs_css


def format_needs_reason(expr: str, names_by_id: dict[str, str]) -> str:
    """Turn a boolean ``needs`` expression into a plain sentence using option names."""
    tree = parse_expr(expr)

    def fmt(node: ast.AST, neg: bool = False) -> str:
        if isinstance(node, ast.Expression):
            return fmt(node.body, neg)
        if isinstance(node, ast.Name):
            label = names_by_id.get(node.id, node.id)
            return f"without {label}" if neg else label
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
            if isinstance(node.operand, ast.Name):
                return fmt(node.operand, not neg)
            inner = fmt(node.operand, False)
            return inner if neg else f"not ({inner})"
        if isinstance(node, ast.BoolOp):
            if neg:
                # De Morgan for readability
                sep = " or " if isinstance(node.op, ast.And) else " and "
                return sep.join(fmt(v, True) for v in node.values)
            sep = " and " if isinstance(node.op, ast.And) else " or "
            parts = [fmt(v, False) for v in node.values]
            if len(parts) > 1 and isinstance(node.op, ast.Or):
                return " or ".join(parts)
            return sep.join(parts)
        return ""

    phrase = fmt(tree)
    if phrase.startswith("without "):
        return f"Only available {phrase}."
    return f"Needs {phrase}."


def build_floor_plan_svg(room: dict[str, Any]) -> str:
    """Render a clean data-driven floor plan SVG from room geometry."""
    walls = validate_room(room)
    walls_by_id = {w.id: w for w in walls}
    xs = [w.start[0] for w in walls]
    ys = [w.start[1] for w in walls]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    pad = 26.0
    # Flip Y so +Y goes up in architectural view
    vx0 = min_x - pad
    vy0 = -max_y - pad
    vw = (max_x - min_x) + 2 * pad
    vh = (max_y - min_y) + 2 * pad

    def pt(x: float, y: float) -> tuple[float, float]:
        return x, -y

    poly_pts = " ".join(f"{pt(*w.start)[0]:.1f},{pt(*w.start)[1]:.1f}" for w in walls)
    parts = [f'<polygon points="{poly_pts}" fill="#fbf7ef" stroke="#142b31" stroke-width="3.5"/>']

    for th in room.get("things", []):
        w = walls_by_id.get(th["wall"])
        if not w:
            continue
        size = th.get("size", [12, 12, 12])
        u0 = float(th["at"])
        u1 = u0 + float(size[0])
        v0 = float(th.get("off", 0))
        v1 = v0 + float(size[1])
        if size[1] < 1.5:
            continue
        corners = [pt(*w.to_world(u, v)[:2]) for u, v in ((u0, v0), (u1, v0), (u1, v1), (u0, v1))]
        cpts = " ".join(f"{x:.1f},{y:.1f}" for x, y in corners)
        cx = sum(x for x, _ in corners) / 4
        cy = sum(y for _, y in corners) / 4
        if th.get("z", 0) >= 48:  # hangs over other things: only its outline, as on any floor plan
            parts.append(f'<polygon points="{cpts}" fill="none" stroke="#7d898b" stroke-width="1" stroke-dasharray="3 2"/>')
            continue
        parts.append(f'<polygon points="{cpts}" fill="#fff" stroke="#7d898b" stroke-width="1.2"/>')
        label = th["id"].rstrip("0123456789").replace("_", " ").strip()
        if len(label) * 4.4 <= max(x for x, _ in corners) - min(x for x, _ in corners):  # else it runs over its neighbors
            parts.append(f'<text x="{cx:.1f}" y="{cy + 3:.1f}" font-size="8" fill="#4d5a5d" text-anchor="middle">{html.escape(label)}</text>')

    for op in room.get("openings", []):
        w = walls_by_id.get(op["wall"])
        if not w:
            continue
        u0 = float(op["at"])
        u1 = u0 + float(op["width"])
        p0 = pt(*w.to_world(u0, 0)[:2])
        p1 = pt(*w.to_world(u1, 0)[:2])
        parts.append(f'<line x1="{p0[0]:.1f}" y1="{p0[1]:.1f}" x2="{p1[0]:.1f}" y2="{p1[1]:.1f}" stroke="#fbf7ef" stroke-width="5"/>')
        if op.get("kind") == "door":
            hinge_u = u0 if op.get("hinge", "start") == "start" else u1
            swing_d = float(op["width"]) * (1.0 if op.get("swing", "in") == "in" else -1.0)
            ph = pt(*w.to_world(hinge_u, 0)[:2])
            po = pt(*w.to_world(hinge_u, swing_d)[:2])
            parts.append(f'<line x1="{ph[0]:.1f}" y1="{ph[1]:.1f}" x2="{po[0]:.1f}" y2="{po[1]:.1f}" stroke="#98481f" stroke-width="2.2"/>')

    for w in walls:
        mx, my = w.to_world(w.length / 2, -10)[:2]
        sx, sy = pt(mx, my)
        # Angle in SVG coordinates (y flipped), kept upright (-90..90 deg)
        ang = math.degrees(math.atan2(-w.u[1], w.u[0]))
        if ang > 90:
            ang -= 180
        elif ang <= -90:
            ang += 180
        parts.append(
            f'<text x="0" y="0" transform="translate({sx:.1f} {sy:.1f}) rotate({ang:.1f})" '
            f'dy="3" font-size="9.5" font-weight="700" fill="#1c2b2f" text-anchor="middle">'
            f'{html.escape(w.name.split(" (")[0])}</text>'
        )

    return (
        f'<svg class="plan" viewBox="{vx0:.1f} {vy0:.1f} {vw:.1f} {vh:.1f}" '
        f'role="img" aria-label="Room floor plan">{"".join(parts)}</svg>'
    )


def _load_walk_data(job_dir: Path, design: dict[str, Any], boxes: dict[str, Any]) -> dict[str, Any] | None:
    """Validate and encode walk sprite sheets; return None (and log) if missing or broken."""
    walk_meta = boxes.get("walk")
    if not walk_meta or design.get("walk") is None:
        return None
    try:
        if not isinstance(walk_meta, dict):
            raise ValueError("boxes.walk must be an object")
        vid = walk_meta["view"]
        view_ids = {v["id"] for v in design.get("views", [])}
        if vid not in view_ids or vid not in boxes.get("views", {}):
            raise ValueError(f"unknown walk view {vid!r}")
        box = walk_meta["box"]
        if (
            not isinstance(box, list)
            or len(box) != 4
            or not all(isinstance(n, (int, float)) for n in box)
            or box[2] <= box[0]
            or box[3] <= box[1]
        ):
            raise ValueError(f"invalid walk box {box!r}")
        frames = int(walk_meta["frames"])
        columns = int(walk_meta["columns"])
        if frames <= 0 or columns <= 0:
            raise ValueError("walk frames and columns must be positive")
        img_dir = job_dir / "site" / "img" / vid
        person_path = img_dir / str(walk_meta["sheet"])
        shadow_path = img_dir / str(walk_meta["shadow"])
        for p in (person_path, shadow_path):
            if not p.is_file():
                raise FileNotFoundError(f"missing walk sheet {p}")
            with Image.open(p) as im:
                im.verify()
            with Image.open(p) as im2:
                im2.load()

        vinfo = boxes["views"][vid]
        nearer = walk_meta.get("nearer") or {}
        opt_layers: dict[str, list[dict[str, Any]]] = {}
        for oid in nearer:
            items = []
            for name, how, _ids in vinfo.get("stack", []):
                if how == "over" and (name == f"opt_{oid}" or name.startswith(f"{oid}_over_")) and name in vinfo.get("layers", {}):
                    items.append({"k": name, "box": vinfo["layers"][name]})
            if items:
                opt_layers[oid] = items

        return {
            "view": vid,
            "box": [int(x) for x in box],
            "frames": frames,
            "columns": columns,
            "fps": WALK_FPS,
            "person": "data:image/webp;base64," + _b64(person_path),
            "shadow": "data:image/webp;base64," + _b64(shadow_path),
            "nearer": nearer,
            "layers": opt_layers,
        }
    except Exception as exc:
        print(f"walk omitted from page: {exc}", file=sys.stderr)
        return None


def build_page(job_dir: Path) -> Path:
    """Build self-contained ``job_dir/site/index.html`` and return its path."""
    room = json.loads((job_dir / "room.json").read_text(encoding="utf-8"))
    design = json.loads((job_dir / "design.json").read_text(encoding="utf-8"))
    validate_design(design, room)
    prices = load_prices(job_dir)
    boxes_path = job_dir / "site" / "boxes.json"
    if not boxes_path.exists():
        raise FileNotFoundError(f"Missing {boxes_path}; run layers.py first")
    boxes = json.loads(boxes_path.read_text(encoding="utf-8"))

    job_meta_path = job_dir / "job.json"
    job_meta = json.loads(job_meta_path.read_text(encoding="utf-8")) if job_meta_path.exists() else {}

    title = str(job_meta.get("title") or design.get("title") or "Room proposal")
    client = str(job_meta.get("client") or "").strip()
    from_name = str(job_meta.get("from") or "KAMOTec").strip()
    email = str(job_meta.get("email") or "").strip()
    good_until = str(job_meta.get("good_until") or "").strip()

    full_design, _ = split_removable(design, room)
    active_expr, effective_css, needs_css = build_effective_helpers(full_design)

    options = design.get("options", [])
    names_by_id = {o["id"]: o["name"] for o in options}
    looks = design.get("looks", [])
    views = design.get("views", [])
    stops = design.get("stops", [])

    start_picks = looks[0]["options"] if looks else []
    start_active = selected(design, start_picks)

    # Partition options into ordered groups (radio) and add-ons (switches), preserving appearance order
    groups: dict[str, list[dict[str, Any]]] = {}
    addons: list[dict[str, Any]] = []
    group_order: list[str] = []
    for opt in options:
        grp = opt.get("group")
        if grp:
            if grp not in groups:
                groups[grp] = []
                group_order.append(grp)
            groups[grp].append(opt)
        else:
            addons.append(opt)

    # Per-option pricing & CSS custom properties
    opt_prices = {o["id"]: option_price(o, prices) for o in options}
    opt_days = {o["id"]: option_days(o) for o in options}
    opt_dry = {o["id"]: int(o.get("drying_days") or 0) for o in options}

    light_ids = list(boxes["LIGHTS"])
    keep_map = boxes["KEEP"]
    walk_data = _load_walk_data(job_dir, design, boxes)

    # Cache base64 WebP URLs
    img_cache: dict[tuple[str, str], str] = {}

    def img_url(vid: str, lname: str) -> str:
        key = (vid, lname)
        if key not in img_cache:
            p = job_dir / "site" / "img" / vid / f"{lname}.webp"
            img_cache[key] = "data:image/webp;base64," + _b64(p)
        return img_cache[key]

    def layer_tag(vid: str, lname: str, vw: int, vh: int, cls: str, data_k: str | None = None) -> str:
        x0, y0, x1, y1 = boxes["views"][vid]["layers"][lname]
        dk = f' data-k="{html.escape(data_k or lname)}"' if data_k is not None or "today-ly" not in cls else ""
        return (
            f'<img class="{cls}"{dk} alt="" src="{img_url(vid, lname)}" '
            f'style="left:{x0 / vw * 100:.3f}%;top:{y0 / vh * 100:.3f}%;'
            f'width:{(x1 - x0) / vw * 100:.3f}%;height:{(y1 - y0) / vh * 100:.3f}%">'
        )

    # Dynamic CSS rules
    css_rules: list[str] = []
    css_rules.append(
        '@property --days{syntax:"<integer>";inherits:true;initial-value:0}'
        '@property --tot{syntax:"<integer>";inherits:true;initial-value:0}'
        '@property --part{syntax:"<integer>";inherits:true;initial-value:0}'
        '@property --gap{syntax:"<integer>";inherits:true;initial-value:0}'
    )

    # CSS day/price calculation on :root (html)
    d_inits = "".join(f"--d_{o['id']}:0;" for o in options if opt_days[o["id"]] > 0)
    dry_inits = "".join(f"--dry_{o['id']}:0;" for o in options if opt_dry[o["id"]] > 0)
    p_inits = "".join(f"--p_{o['id']}:0;" for o in options if opt_prices[o["id"]] != 0)
    d_terms = [f"var(--d_{o['id']})" for o in options if opt_days[o["id"]] > 0]
    d_sum_expr = f"calc({' + '.join(d_terms)})" if len(d_terms) > 1 else (d_terms[0] if d_terms else "0")
    dry_terms = [f"var(--dry_{o['id']})" for o in options if opt_dry[o["id"]] > 0]
    dry_max_expr = (
        f"max({', '.join(dry_terms)})" if len(dry_terms) > 1 else (dry_terms[0] if dry_terms else "0")
    )
    p_terms = [f"var(--p_{o['id']})" for o in options if opt_prices[o["id"]] != 0]
    p_sum_expr = f"calc({' + '.join(p_terms)})" if len(p_terms) > 1 else (p_terms[0] if p_terms else "0")

    drive_num = _fmt_num(float(prices["drive"]))
    smallest_num = _fmt_num(float(prices["smallest_visit"]))
    css_rules.append(
        f"html{{{d_inits}{dry_inits}{p_inits}--any:0;"
        f"--days:calc(round(up,calc({d_sum_expr} - 0.000001)) + {dry_max_expr});"
        f"--part:calc((var(--days) - {d_sum_expr}) * {drive_num});"
        f"--raw:calc({p_sum_expr} + var(--part));"
        f"--gap:calc(max(0,var(--any) * ({smallest_num} - var(--raw))));"
        f"--tot:calc(var(--any) * max({smallest_num},var(--raw)))}}"
    )

    any_selectors: list[str] = []
    for o in options:
        oid = o["id"]
        ecss = effective_css(oid)
        any_selectors.append(ecss)
        decls = ["--any:1"]
        if opt_days[oid] > 0:
            decls.append(f"--d_{oid}:{_fmt_num(opt_days[oid])}")
        if opt_dry[oid] > 0:
            decls.append(f"--dry_{oid}:{opt_dry[oid]}")
        if opt_prices[oid] != 0:
            decls.append(f"--p_{oid}:{opt_prices[oid]}")
        css_rules.append(f"html{ecss}{{{';'.join(decls)}}}")
        css_rules.append(f"body{ecss} .i-{oid}{{display:flex}}")

        ncss = needs_css(oid)
        if ncss:
            css_rules.append(
                f"body:not({ncss}) .t-{oid}{{background:none;border-style:dashed;pointer-events:none}}"
                f"body:not({ncss}) .t-{oid}>:is(b,.mark,.info,.sw-opt){{opacity:.5}}"
                f"body:not({ncss}) .t-{oid} .need{{display:block}}"
                f"body:not({ncss}) .t-{oid} .p{{display:none}}"
            )

    if any_selectors:
        any_sel = f":is({','.join(any_selectors)})"
        css_rules.append(f"body{any_sel} .part-row{{display:flex}}")
        css_rules.append(f"body{any_sel} .min-row{{display:flex}}")

    # First price vs Final price (if any active option depends on an untaped measurement)
    untaped_opts = untaped_options(room, design)
    if untaped_opts:
        untaped_sel = f":is({','.join(effective_css(oid) for oid in sorted(untaped_opts))})"
        css_rules.append(
            f"body{untaped_sel} .price-note .first{{display:block}}"
            f"body{untaped_sel} .price-note .final{{display:none}}"
        )

    # View tabs & per-view aspect ratios
    for vw in views:
        vid = vw["id"]
        w, h = boxes["views"][vid]["size"]
        css_rules.append(f"body:has(#view_{vid}:checked) .v-{vid}{{display:block}}")
        css_rules.append(f"body:has(#view_{vid}:checked) .pic{{aspect-ratio:{w}/{h}}}")

    # Layer visibility rules (exact match to layers.compose())
    lit_css = (
        f":is({','.join(effective_css(lid) for lid in light_ids)})"
        if len(light_ids) > 1
        else (effective_css(light_ids[0]) if light_ids else "")
    )
    if lit_css:
        css_rules.append(f"body{lit_css} .ly.day,body:not({lit_css}) .ly.lit{{visibility:hidden!important}}")
        if walk_data:
            css_rules.append(f"body{lit_css} .walk-person{{filter:brightness({DIM ** (1.0 / 2.4):.4f})}}")

    # One class per set of options a layer needs
    layer_cls: dict[tuple[str, ...], str] = {(): "on"}
    for vw in views:
        for _, _, ids in boxes["views"][vw["id"]]["stack"]:
            if tuple(ids) not in layer_cls:
                cls = layer_cls[tuple(ids)] = f"k{len(layer_cls)}"
                css_rules.append(f"body{''.join(effective_css(i) for i in ids)} .{cls}{{visibility:visible}}")

    # Build HTML for view stages
    view_wraps: list[str] = []
    for vw in views:
        vid = vw["id"]
        vinfo = boxes["views"][vid]
        vw_px, vh_px = vinfo["size"]
        lmeta = vinfo["layers"]
        layers_html: list[str] = []

        today_layers: list[str] = []  # the bare room and the things that are in it now
        for name, how, ids in vinfo["stack"]:
            cls = f"ly {how} {layer_cls[tuple(ids)]}"
            has_lit = f"{name}-lit" in lmeta
            layers_html.append(layer_tag(vid, name, vw_px, vh_px, cls + (" day" if has_lit else ""), name))
            if has_lit:
                layers_html.append(layer_tag(vid, f"{name}-lit", vw_px, vh_px, f"{cls} lit", f"{name}-lit"))
            if all(i in keep_map for i in ids):
                today_layers.append(layer_tag(vid, name, vw_px, vh_px, f"today-ly {how}", None))
        walk_canvases = ""
        if walk_data and walk_data["view"] == vid:
            wx0, wy0, wx1, wy1 = walk_data["box"]
            wstyle = (
                f"left:{wx0 / vw_px * 100:.3f}%;top:{wy0 / vh_px * 100:.3f}%;"
                f"width:{(wx1 - wx0) / vw_px * 100:.3f}%;height:{(wy1 - wy0) / vh_px * 100:.3f}%"
            )
            walk_canvases = (
                f'<canvas class="walk-shadow multiply" style="{wstyle}" aria-hidden="true"></canvas>'
                f'<canvas class="walk-person" style="{wstyle}" aria-hidden="true"></canvas>'
            )
        layers_html.append(walk_canvases)
        layers_html.append(f'<div class="today">{"".join(today_layers)}</div>')
        view_wraps.append(f'<div class="wrap v-{html.escape(vid)}">{"".join(layers_html)}</div>')

    # Tabs
    tabs_html = "".join(
        f'<label><input type="radio" name="view" id="view_{html.escape(v["id"])}"'
        f'{" checked" if i == 0 else ""} autocomplete="off"><span>{html.escape(v["name"])}</span></label>'
        for i, v in enumerate(views)
    )
    if stops:
        tabs_html += '<label class="gl-only"><input type="radio" name="view" id="look" autocomplete="off"><span>Look around</span></label>'

    # Looks buttons
    looks_html = ""
    for i, lk in enumerate(looks):
        lq = quote(design, prices, lk["options"])
        pressed = "true" if i == 0 else "false"
        looks_html += (
            f'<button type="button" class="look" aria-pressed="{pressed}">'
            f'<b>{html.escape(lk["name"])}</b>'
            f'<span class="lp">${lq["total"]:,}</span>'
            f'</button>'
        )

    # Groups & Add-ons controls
    controls_html: list[str] = []
    for grp in group_order:
        gslug = _slug(grp)
        gname = f"grp_{gslug}"
        gopts = groups[grp]
        tiles: list[str] = []
        any_in_start = any(o["id"] in start_active for o in gopts)
        for o in gopts:
            oid = o["id"]
            p = opt_prices[oid]
            ptxt = "Included" if p == 0 else f"+${p:,}"
            chk = " checked" if oid in start_active else ""
            need_html = (
                f'<span class="need">{html.escape(format_needs_reason(o["needs"], names_by_id))}</span>'
                if o.get("needs") else ""
            )
            tiles.append(
                f'<label class="t t-{oid}">'
                f'<input type="radio" name="{gname}" id="{oid}"{chk} autocomplete="off">'
                f'<span class="mark"></span><b>{html.escape(o["name"])}</b>'
                f'<span class="p">{ptxt}</span>{need_html}</label>'
            )
        none_chk = "" if any_in_start else " checked"
        tiles.append(
            f'<label class="t none t-none_{gslug}">'
            f'<input type="radio" name="{gname}" id="none_{gslug}"{none_chk} autocomplete="off">'
            f'<span class="mark"></span><b>None of these</b></label>'
        )
        controls_html.append(
            f'<fieldset><legend>{html.escape(grp.replace("_", " ").capitalize())} <small>Choose one</small></legend>'
            f'<div class="g">{"".join(tiles)}</div></fieldset>'
        )

    if addons:
        switches: list[str] = []
        for o in addons:
            oid = o["id"]
            p = opt_prices[oid]
            ptxt = "Included" if p == 0 else f"+${p:,}"
            chk = " checked" if oid in start_active else ""
            need_html = (
                f'<span class="need">{html.escape(format_needs_reason(o["needs"], names_by_id))}</span>'
                if o.get("needs") else ""
            )
            switches.append(
                f'<label class="t addon t-{oid}">'
                f'<input type="checkbox" id="{oid}"{chk} autocomplete="off">'
                f'<span class="info"><b>{html.escape(o["name"])}</b><span class="p">{ptxt}</span></span>'
                f'<span class="sw-opt" aria-hidden="true"></span>{need_html}</label>'
            )
        controls_html.append(
            f'<fieldset><legend>Add-ons <small>Toggle any</small></legend>'
            f'<div class="addons">{"".join(switches)}</div></fieldset>'
        )

    # Itemized "What is in the price" rows
    list_rows = []
    for o in options:
        oid = o["id"]
        p = opt_prices[oid]
        ptxt = "Included" if p == 0 else f"${p:,}"
        desc = f'<span class="item-desc">{html.escape(o["text"])}</span>' if o.get("text") else ""
        list_rows.append(
            f'<div class="list-row i-{oid}">'
            f'<div class="item-main"><span class="item-name">{html.escape(o["name"])}</span>{desc}</div>'
            f'<b>{ptxt}</b></div>'
        )
    list_rows.append(
        '<div class="part-row"><div class="item-main"><span class="item-name">Rounding up to full days</span>'
        '<span class="item-desc">Part days and drying days count as full days.</span></div>'
        '<b class="part-p"></b></div>'
    )
    list_rows.append(
        '<div class="min-row"><div class="item-main"><span class="item-name">Minimum visit</span>'
        '<span class="item-desc">Smallest visit total applies.</span></div>'
        '<b class="gap-p"></b></div>'
    )

    # 360 stops payload (only non-secret layer data)
    stops_data = []
    rounds_data: dict[str, dict[str, Any]] = {}
    for st in stops:
        sid = st["id"]
        vinfo = boxes["views"][sid]
        stops_data.append({
            "id": sid,
            "name": st["name"],
            "eye": st["eye"],
            "size": vinfo["size"],
            "stack": vinfo["stack"],
        })
        rounds_data[sid] = {
            lname: {"src": img_url(sid, lname), "box": box}
            for lname, box in vinfo["layers"].items()
        }

    # Client-side DATA (strictly zero hours, rates, materials, drive, or private lines)
    js_data = {
        "VIEWS": [{"id": v["id"], "name": v["name"], "eye": v["eye"], "look_at": v["look_at"]} for v in views],
        "STOPS": stops_data,
        "ROUNDS": rounds_data,
        "LIGHTS": light_ids,
        "OPTIONS": {
            o["id"]: {
                "name": o["name"],
                "price": opt_prices[o["id"]],
                "css": effective_css(o["id"]),
                "needsCss": needs_css(o["id"]),
            }
            for o in options
        },
        "KEEP": {
            o["id"]: effective_css(o["id"])
            for o in full_design["options"]
            if o["id"].startswith("keep_")
        },
        "LOOKS": [
            {
                "name": lk["name"],
                "options": lk["options"],
                "active": sorted(selected(design, lk["options"])),
            }
            for lk in looks
        ],
        "GROUPS": {_slug(g): [o["id"] for o in gopts] for g, gopts in groups.items()},
        "ADDONS": [o["id"] for o in addons],
        "EMAIL": email,
        "TITLE": title,
        "CLIENT": client,
        "FROM": from_name,
        "WALK": walk_data,
    }

    all_css = font_css() + (HERE / "page.css").read_text(encoding="utf-8") + "\n" + "\n".join(css_rules)
    page_js = (HERE / "page.js").read_text(encoding="utf-8")

    client_hdr = f"<b>{html.escape(client)}</b>" if client else ""
    foot_parts = [html.escape(from_name)]
    if email:
        foot_parts.append(f'<a href="mailto:{html.escape(email)}">{html.escape(email)}</a>')
    if good_until:
        foot_parts.append(f"Prices are good through {html.escape(good_until)}.")

    looks_section = (
        f'<fieldset class="pick js-only"><legend>Looks to start from</legend><div class="looks">{looks_html}</div></fieldset>'
        if looks else ""
    )

    go_label = f"Email {html.escape(from_name)} this room" if email else "Send this room"
    mailto_base = f"mailto:{html.escape(email)}?subject={html.escape(title)}"
    data_json = json.dumps(js_data, separators=(",", ":")).replace("</", "<\\/")
    walk_btn = (
        '<button type="button" class="walk-btn js-only" aria-pressed="false">Show someone walking in</button>'
        if walk_data else ""
    )

    doc_html = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>{html.escape(title)}</title>
<style>{all_css}</style>
</head>
<body>
<header class="head">
  <div class="brand">{LOGO_SVG}<span>KAMO<i>Tec</i></span></div>
  <div class="r">{html.escape(title)}{client_hdr}</div>
</header>
<main>
  <form autocomplete="off">
    <h1>{html.escape(title)}</h1>
    <p class="say">Pick a starting look or choose options below. The picture, working days, and total update together.</p>
    {looks_section}
    <h2>Options</h2>
    {build_floor_plan_svg(room)}
    {"".join(controls_html)}
    <a class="go" href="{mailto_base}">{go_label}</a>
    <p class="after"><span class="nojs">Take a screenshot of your choices and total to send. </span>The total includes all work, materials, travel, and sales tax.</p>
  </form>
  <section class="stage" aria-label="Room preview">
    <div class="tabs" role="group" aria-label="Views">{tabs_html}</div>
    <figure class="pic" role="group" aria-label="Room layers">
      {"".join(view_wraps)}
      <canvas class="around" tabindex="0" role="img" aria-label="360 room view. Drag to look around."></canvas>
      <div class="stop-nav" aria-label="Room spots"></div>
      <div class="stop-arrows" aria-label="Move to another spot"></div>
      <span class="side l">Before</span>
      <span class="side r">After</span>
      {walk_btn}
      <div class="grip"></div>
      <input type="range" id="x" min="0" max="100" value="50" aria-label="Before and after slider">
    </figure>
    <div class="bar">
      <div class="sumup">
        <span class="lbl">Total</span>
        <output class="tot" aria-live="polite"></output>
        <b class="when"></b>
      </div>
      <label class="cmp"><input type="checkbox" id="today" autocomplete="off"><span class="sw"></span><span>Before and after</span></label>
    </div>
    <div class="price-note" aria-live="polite">
      <span class="first">First price. I measure the room before the final price.</span>
      <span class="final">Final price</span>
    </div>
  </section>
</main>
<section class="folds">
  <details open>
    <summary><span>What is in the price</span></summary>
    <div class="list">
      {"".join(list_rows)}
      <div class="sum"><span>Total</span><output class="tot2"></output></div>
    </div>
  </details>
  <p class="foot">{" &middot; ".join(foot_parts)}</p>
</section>
<script>
const DATA={data_json};
{page_js}
</script>
</body>
</html>
"""

    out_path = job_dir / "site" / "index.html"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(doc_html, encoding="utf-8")
    return out_path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build self-contained Room Studio proposal page.")
    parser.add_argument("job", nargs="?", default=".", help="Path to job directory (default: .)")
    args = parser.parse_args(argv)
    out = build_page(Path(args.job))
    size_mb = out.stat().st_size / 1e6
    print(f"Wrote {out} ({size_mb:.2f} MB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
