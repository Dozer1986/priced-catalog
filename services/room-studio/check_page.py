"""Verify built site/index.html and doc/proposal.pdf against price.py and layers.compose()."""
from __future__ import annotations

import argparse
import json
import random
import re
import subprocess
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from build_pdf import chromium_exe
from layers import compose, shown_layers
from price import is_final_price, load_prices, option_price, quote
from schema import selected, split_removable


def _expected_layers(
    boxes: dict[str, Any],
    full_design: dict[str, Any],
    view_id: str,
    selected_ids: list[str],
) -> set[str]:
    on = selected(full_design, [*selected_ids, *boxes.get("KEEP", {})])
    return {name for name, _ in shown_layers(boxes, view_id, on)}


def _check_html_forbidden(html_text: str, design: dict[str, Any], prices: dict[str, Any]) -> tuple[bool, str]:
    bare = re.sub(r"data:[\w/+-]+;base64,[A-Za-z0-9+/=]+", "", html_text)
    if len(html_text.encode("utf-8")) >= 25_000_000:
        return False, "index.html exceeds 25 MB"

    bad_words = re.findall(
        r"\b(?:hours?|labor|material_fee|sales_tax|smallest_visit|per\s+hour|per\s+trip|per\s+mile)\b",
        bare,
        re.I,
    )
    if bad_words:
        return False, f"Forbidden words in HTML source: {sorted(set(bad_words))}"

    for opt in design.get("options", []):
        for priv in opt.get("private") or ():
            pname = priv.get("name", "").strip()
            if pname and re.search(re.escape(pname), bare, re.I):
                return False, f"Private line name {pname!r} found in HTML source"

    # Check DATA payload in <script>
    m = re.search(r"const\s+DATA\s*=\s*", bare)
    if not m:
        return False, "Could not locate DATA JSON in index.html"
    data, end_idx = json.JSONDecoder().raw_decode(bare, m.end())
    raw_data = bare[m.end() : end_idx]
    for forbidden_key in ("hours", "materials", "private", "rates", "drive", "smallest_visit", "material_fee", "sales_tax"):
        if re.search(rf'"{forbidden_key}"', raw_data):
            return False, f"Forbidden key {forbidden_key!r} found in DATA"

    # Check no raw CSS vars leak hours/rates/materials/drive
    css_part = "\n".join(re.findall(r"<style>(.*?)</style>", bare, re.S))
    for bad_var in ("--h_", "--hours", "--rate", "--materials", "--drive"):
        if bad_var in css_part:
            return False, f"Forbidden CSS variable {bad_var!r} found"

    # Check visible text outside style/script for rate/material/private numbers as dollar figures
    vis_text = re.sub(r"<style>.*?</style>|<script>.*?</script>", "", bare, flags=re.S)
    valid_dollars = {option_price(o, prices) for o in design.get("options", [])}
    for lk in design.get("looks", []):
        valid_dollars.add(quote(design, prices, lk["options"])["total"])
    # Any dollar literal in visible static HTML must be from option prices or look totals
    for dm in re.findall(r"\$([\d,]+)", vis_text):
        val = int(dm.replace(",", ""))
        if val not in valid_dollars:
            return False, f"Unexpected static dollar figure ${val} in HTML"

    # Verify DATA.OPTIONS[id].price matches price.py and no hours-derived 'd' field is present
    for opt in design.get("options", []):
        oid = opt["id"]
        if oid not in data.get("OPTIONS", {}):
            return False, f"Missing option {oid!r} in DATA.OPTIONS"
        if "d" in data["OPTIONS"][oid]:
            return False, f"Hours-derived field 'd' found in DATA.OPTIONS[{oid!r}]"
    return True, "No forbidden fields, words, or private lines in index.html"


def _check_pdf(job_dir: Path, design: dict[str, Any], prices: dict[str, Any]) -> tuple[bool, str]:
    pdf_path = job_dir / "doc" / "proposal.pdf"
    if not pdf_path.exists():
        return False, f"Missing {pdf_path}"
    info = subprocess.run(["pdfinfo", str(pdf_path)], capture_output=True, text=True, check=False)
    if info.returncode != 0:
        return False, f"pdfinfo failed: {info.stderr.strip()}"
    pm = re.search(r"Pages:\s+(\d+)", info.stdout)
    pages = int(pm.group(1)) if pm else 0
    if not (2 <= pages <= 3):
        return False, f"PDF must be 2 to 3 pages, got {pages}"

    txt_proc = subprocess.run(["pdftotext", "-layout", str(pdf_path), "-"], capture_output=True, text=True, check=False)
    if txt_proc.returncode != 0:
        return False, f"pdftotext failed: {txt_proc.stderr.strip()}"
    pdf_txt = txt_proc.stdout
    if len(pdf_txt.strip()) < 80:
        return False, "PDF contains insufficient extractable text"

    bad = re.findall(
        r"\b(?:hours?|labor|material_fee|sales_tax|smallest_visit|per\s+hour|per\s+trip|per\s+mile)\b",
        pdf_txt,
        re.I,
    )
    if bad:
        return False, f"Forbidden words in PDF text: {sorted(set(bad))}"
    for opt in design.get("options", []):
        for priv in opt.get("private") or ():
            pname = priv.get("name", "").strip()
            if pname and re.search(re.escape(pname), pdf_txt, re.I):
                return False, f"Private line {pname!r} found in PDF text"

    looks = design.get("looks", [])
    look_opts = looks[0]["options"] if looks else []
    q = quote(design, prices, look_opts)

    allowed_dollars = {q["total"], q["part_days"], q["min_adjustment"], *(it["price"] for it in q["items"])}
    found_dollars = [int(x.replace(",", "")) for x in re.findall(r"\$([\d,]+)", pdf_txt)]
    if q["total"] not in found_dollars:
        return False, f"PDF total ${q['total']:,} not found in PDF text (found {found_dollars})"
    bad_dollars = [x for x in found_dollars if x not in allowed_dollars]
    if bad_dollars:
        return False, f"Unexpected dollar figures in PDF: {bad_dollars}"

    expected_days = f"about {q['days']} working day{'s' if q['days'] != 1 else ''}"
    if q["days"] > 0 and expected_days not in pdf_txt:
        return False, f"Expected working days text {expected_days!r} not found in PDF"

    return True, f"PDF valid ({pages} pages, total ${q['total']:,}, {expected_days})"


def _corners_check(page, label: str) -> tuple[bool, str]:
    controls = page.locator("label:not(.z), summary, button, .go").all()
    checked = 0
    bad_hits: list[str] = []
    for ctrl in controls:
        if not ctrl.is_visible():
            continue
        skip = ctrl.evaluate(
            "el => !!el.querySelector('input:disabled') || getComputedStyle(el).pointerEvents === 'none'"
        )
        if skip:
            continue
        ctrl.evaluate(
            "el => el.scrollIntoView({block: innerWidth < 901 ? 'end' : 'center', inline: 'center'})"
        )
        checked += 1
        misses = ctrl.evaluate(
            """el => {
                const r = el.getBoundingClientRect();
                if (r.width < 8 || r.height < 8) return [];
                const pts = [[3, 3], [r.width - 3, 3], [3, r.height - 3], [r.width - 3, r.height - 3]];
                return pts.filter(([dx, dy]) => {
                    const hit = document.elementFromPoint(r.left + dx, r.top + dy);
                    return !hit || !el.contains(hit);
                });
            }"""
        )
        if misses:
            txt = ctrl.inner_text().strip().replace("\n", " ")[:40]
            bad_hits.append(f"{txt!r}: missed {misses}")
    if bad_hits:
        return False, f"{label}: corner misses on {bad_hits[:3]}"
    return True, f"{label}: {checked} visible controls passed 3px corner hit-test"


def _click_corner_interactions(page, design: dict[str, Any], viewport_w: int) -> tuple[bool, str]:
    """Perform real mouse clicks 3px inside corners of tabs, looks, options, switches, and toggles."""
    # 1. Click a non-active view tab near bottom-right corner
    tabs = page.locator(".tabs label").all()
    if len(tabs) >= 2:
        t = tabs[1]
        t.evaluate("el => el.scrollIntoView({block: 'center'})")
        box = t.bounding_box()
        assert box is not None
        page.mouse.click(box["x"] + box["width"] - 3, box["y"] + box["height"] - 3)
        if not t.locator("input").is_checked():
            return False, f"w={viewport_w}: view tab did not activate on corner click"
        tabs[0].evaluate("el => el.scrollIntoView({block: 'center'})")
        box0 = tabs[0].bounding_box()
        assert box0 is not None
        page.mouse.click(box0["x"] + 3, box0["y"] + 3)

    # 2. Click a look button near top-right corner
    looks = page.locator(".look").all()
    if len(looks) >= 2:
        lk = looks[1]
        lk.evaluate("el => el.scrollIntoView({block: innerWidth < 901 ? 'end' : 'center'})")
        box = lk.bounding_box()
        assert box is not None
        page.mouse.click(box["x"] + box["width"] - 3, box["y"] + 3)
        if lk.get_attribute("aria-pressed") != "true":
            return False, f"w={viewport_w}: look button did not activate on corner click"

    # 3. Click an add-on switch near bottom-left corner
    addons = page.locator("label.addon").all()
    for ad in addons:
        if ad.evaluate("el => !el.querySelector('input:disabled') && getComputedStyle(el).pointerEvents !== 'none'"):
            ad.evaluate("el => el.scrollIntoView({block: innerWidth < 901 ? 'end' : 'center'})")
            before = ad.locator("input").is_checked()
            box = ad.bounding_box()
            assert box is not None
            page.mouse.click(box["x"] + 3, box["y"] + box["height"] - 3)
            after = ad.locator("input").is_checked()
            if after == before:
                return False, f"w={viewport_w}: add-on switch did not toggle on corner click"
            break

    # 4. Click "None of these" radio tile near top-left corner
    nones = page.locator("label.t.none").all()
    if nones:
        nn = nones[0]
        nn.evaluate("el => el.scrollIntoView({block: innerWidth < 901 ? 'end' : 'center'})")
        box = nn.bounding_box()
        assert box is not None
        page.mouse.click(box["x"] + 3, box["y"] + 3)
        if not nn.locator("input").is_checked():
            return False, f"w={viewport_w}: 'None of these' did not select on corner click"

    # 5. Click Before/after toggle near top-right corner
    cmp_lbl = page.locator("label.cmp")
    cmp_lbl.evaluate("el => el.scrollIntoView({block: innerWidth < 901 ? 'end' : 'center'})")
    box = cmp_lbl.bounding_box()
    assert box is not None
    before_cmp = cmp_lbl.locator("input").is_checked()
    page.mouse.click(box["x"] + box["width"] - 3, box["y"] + 3)
    if cmp_lbl.locator("input").is_checked() == before_cmp:
        return False, f"w={viewport_w}: before/after toggle did not toggle on corner click"
    page.mouse.click(box["x"] + 3, box["y"] + box["height"] - 3)

    # Restore look 0
    if looks:
        looks[0].evaluate("el => el.scrollIntoView({block: innerWidth < 901 ? 'end' : 'center'})")
        looks[0].click()

    # 6. Click walk button near top-left and bottom-right corners when present
    walk_btn = page.locator(".walk-btn")
    if walk_btn.count() and walk_btn.is_visible():
        walk_btn.evaluate("el => el.scrollIntoView({block: 'center'})")
        wbox = walk_btn.bounding_box()
        assert wbox is not None
        page.mouse.click(wbox["x"] + 3, wbox["y"] + 3)
        if walk_btn.get_attribute("aria-pressed") != "true":
            return False, f"w={viewport_w}: walk button did not activate on top-left corner click"
        wbox2 = walk_btn.bounding_box()
        assert wbox2 is not None
        page.mouse.click(wbox2["x"] + wbox2["width"] - 3, wbox2["y"] + wbox2["height"] - 3)
        if walk_btn.get_attribute("aria-pressed") != "false":
            return False, f"w={viewport_w}: walk button did not hide on bottom-right corner click"

    return True, f"w={viewport_w}: real 3px corner clicks succeeded across tabs, looks, switches, radios, toggle"


def run_checks(job_dir: Path) -> dict[str, Any]:
    room = json.loads((job_dir / "room.json").read_text(encoding="utf-8"))
    design = json.loads((job_dir / "design.json").read_text(encoding="utf-8"))
    prices = load_prices(job_dir)
    boxes = json.loads((job_dir / "site" / "boxes.json").read_text(encoding="utf-8"))
    full_design, _ = split_removable(design, room)

    index_path = job_dir / "site" / "index.html"
    html_text = index_path.read_text(encoding="utf-8")
    url = "file://" + str(index_path.resolve())
    shots_dir = job_dir / "shots"
    shots_dir.mkdir(parents=True, exist_ok=True)

    checks: list[dict[str, Any]] = []

    def add_check(name: str, ok: bool, detail: str) -> None:
        checks.append({"name": name, "ok": bool(ok), "detail": detail})

    # 1. Forbidden content in HTML
    ok, detail = _check_html_forbidden(html_text, design, prices)
    add_check("html_forbidden", ok, detail)

    # 2. PDF checks
    ok, detail = _check_pdf(job_dir, design, prices)
    add_check("pdf_valid", ok, detail)

    groups: dict[str, list[str]] = {}
    addons: list[str] = []
    for o in design.get("options", []):
        g = o.get("group")
        if g:
            slug = re.sub(r"[^a-zA-Z0-9_]+", "_", g).strip("_") or "group"
            groups.setdefault(slug, []).append(o["id"])
        else:
            addons.append(o["id"])
    group_choices = [(g, [*ids, f"none_{g}"]) for g, ids in groups.items()]
    view_ids = [v["id"] for v in design.get("views", [])]

    console_errors: list[str] = []
    exe = chromium_exe()
    from playwright.sync_api import sync_playwright

    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            executable_path=exe,
            args=["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
        ) if exe else pw.chromium.launch(args=["--use-angle=swiftshader", "--enable-unsafe-swiftshader"])

        def open_page(w: int, h: int, js: bool = True, reduced_motion: str = "reduce", **kw):
            ctx = browser.new_context(
                viewport={"width": w, "height": h},
                reduced_motion=reduced_motion,
                java_script_enabled=js,
                **kw,
            )
            pg = ctx.new_page()
            pg.on("pageerror", lambda e: console_errors.append(f"pageerror: {e}"))
            pg.on("console", lambda m: console_errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
            pg.goto(url, wait_until="load")
            pg.evaluate("() => document.fonts.ready")
            return ctx, pg

        # 3. Images loaded & 500 random JS choices
        ctx, page = open_page(1280, 800, js=True)
        bad_imgs = page.evaluate(
            "() => [...document.images].filter(i => !i.complete || i.naturalWidth === 0).map(i => i.dataset.k || i.className)"
        )
        add_check("images_loaded", not bad_imgs, f"All {page.locator('img').count()} images loaded" if not bad_imgs else f"Broken images: {bad_imgs[:5]}")

        rng = random.Random(4)
        js_ok = True
        js_detail = "500 random choices matched price.py and compose()"
        for trial in range(500):
            if trial == 0:
                picks = [f"none_{g}" for g, _ in group_choices]
            elif trial == 1 and design.get("looks"):
                lk0 = set(design["looks"][0]["options"])
                picks = [next((i for i in ids if i in lk0), f"none_{g}") for g, ids in group_choices] + [
                    a for a in addons if a in lk0
                ]
            else:
                picks = [rng.choice(opts) for _, opts in group_choices] + [
                    a for a in addons if rng.random() < 0.45
                ]

            # Click enabled controls in random order as a person could; on some trials also toggle off after enabling
            drop_later = trial % 17 == 5
            dom_ids = page.evaluate(
                """([picks, addons, groups, dropLater]) => {
                    const form = document.querySelector('form');
                    for (const [g, ids] of Object.entries(groups)) {
                        const want = picks.find(p => ids.includes(p)) || ('none_' + g);
                        const lbl = document.querySelector('label[for="' + want + '"], label:has(#' + want + ')');
                        const inp = document.getElementById(want);
                        if (inp && !inp.disabled && !inp.checked) lbl.click();
                    }
                    // Two passes so newly enabled dependent add-ons can be clicked
                    for (let pass = 0; pass < 2; pass++) {
                        for (const a of addons) {
                            const want = picks.includes(a);
                            const inp = document.getElementById(a);
                            const lbl = inp.closest('label');
                            if (inp && !inp.disabled && inp.checked !== want) lbl.click();
                        }
                    }
                    if (dropLater) {
                        for (const a of addons) {
                            const inp = document.getElementById(a);
                            if (inp && inp.checked && !inp.disabled && Math.random() < 0.5) inp.closest('label').click();
                        }
                    }
                    return [...form.querySelectorAll('input:checked')]
                        .map(e => e.id)
                        .filter(id => !id.startsWith('none_'));
                }""",
                [picks, addons, groups, drop_later],
            )
            q = quote(design, prices, dom_ids)
            expected_tot = f"${q['total']:,}"
            expected_days = (
                f"about {q['days']} working day{'s' if q['days'] != 1 else ''}" if q["days"] > 0 else ""
            )
            expected_note = (
                "Final price"
                if is_final_price(room, design, dom_ids)
                else "First price. I measure the room before the final price."
            )

            snap = page.evaluate(
                """viewIds => {
                    const visNote = [...document.querySelectorAll('.price-note span')]
                        .find(s => getComputedStyle(s).display !== 'none')?.textContent.trim() || '';
                    const rowPrices = [...document.querySelectorAll('.list-row, .part-row, .min-row')]
                        .filter(r => getComputedStyle(r).display !== 'none')
                        .map(r => r.querySelector('b').textContent.trim());
                    const views = {};
                    for (const vid of viewIds) {
                        views[vid] = [...document.querySelectorAll(`.v-${vid} .ly`)]
                            .filter(e => getComputedStyle(e).visibility === 'visible')
                            .map(e => e.dataset.k);
                    }
                    return {
                        tot: document.querySelector('.tot').textContent.trim(),
                        tot2: document.querySelector('.tot2').textContent.trim(),
                        when: document.querySelector('.when').textContent.trim(),
                        note: visNote,
                        rowPrices,
                        partVis: getComputedStyle(document.querySelector('.part-row')).display !== 'none',
                        minVis: getComputedStyle(document.querySelector('.min-row')).display !== 'none',
                        views,
                    };
                }""",
                view_ids,
            )

            if snap["tot"] != expected_tot or snap["tot2"] != expected_tot:
                js_ok = False
                js_detail = f"Trial {trial} ({dom_ids}): tot={snap['tot']}/{snap['tot2']} != {expected_tot}"
                break
            if snap["when"] != expected_days:
                js_ok = False
                js_detail = f"Trial {trial} ({dom_ids}): when={snap['when']!r} != {expected_days!r}"
                break
            if snap["note"] != expected_note:
                js_ok = False
                js_detail = f"Trial {trial} ({dom_ids}): note={snap['note']!r} != {expected_note!r}"
                break
            if snap["partVis"] != (q["part_days"] > 0):
                js_ok = False
                js_detail = f"Trial {trial} ({dom_ids}): part-row visible={snap['partVis']} != {q['part_days'] > 0}"
                break
            if snap["minVis"] != (q["min_adjustment"] > 0):
                js_ok = False
                js_detail = f"Trial {trial} ({dom_ids}): min-row visible={snap['minVis']} != {q['min_adjustment'] > 0}"
                break

            row_sum = sum(0 if p == "Included" else int(p.replace("$", "").replace(",", "")) for p in snap["rowPrices"])
            if row_sum != q["total"]:
                js_ok = False
                js_detail = f"Trial {trial} ({dom_ids}): itemized sum {row_sum} != {q['total']}"
                break

            for vid in view_ids:
                got_layers = set(snap["views"][vid])
                want_layers = _expected_layers(boxes, full_design, vid, dom_ids)
                if got_layers != want_layers:
                    js_ok = False
                    js_detail = f"Trial {trial} view={vid} ({dom_ids}): layer diff {got_layers ^ want_layers}"
                    break
            if not js_ok:
                break

        add_check("random_500_js", js_ok, js_detail)
        ctx.close()

        # 4. 50 random choices with JavaScript OFF (testing pure CSS counters, calc(round(up,...)), and recursive needs)
        ctx_nojs, page_nojs = open_page(1280, 800, js=False)
        rng_nojs = random.Random(14)
        nojs_ok = True
        nojs_detail = "50 no-JS random choices matched price.py and compose()"
        for trial in range(50):
            picks = (
                [f"none_{g}" for g, _ in group_choices]
                if trial == 0
                else [rng_nojs.choice(opts) for _, opts in group_choices] + [a for a in addons if rng_nojs.random() < 0.5]
            )
            # Without JS, set radio/checkbox states directly like user clicks (including unmet needs checked in DOM!)
            dom_ids = page_nojs.evaluate(
                """([picks, addons, groups]) => {
                    for (const [g, ids] of Object.entries(groups)) {
                        const want = picks.find(p => ids.includes(p)) || ('none_' + g);
                        document.getElementById(want).checked = true;
                    }
                    for (const a of addons) {
                        document.getElementById(a).checked = picks.includes(a);
                    }
                    return [...document.querySelectorAll('form input:checked')]
                        .map(e => e.id)
                        .filter(id => !id.startsWith('none_'));
                }""",
                [picks, addons, groups],
            )
            q = quote(design, prices, dom_ids)
            expected_note = (
                "Final price"
                if is_final_price(room, design, dom_ids)
                else "First price. I measure the room before the final price."
            )
            snap = page_nojs.evaluate(
                """viewIds => {
                    const csRoot = getComputedStyle(document.documentElement);
                    const csBody = getComputedStyle(document.body);
                    const visNote = [...document.querySelectorAll('.price-note span')]
                        .find(s => getComputedStyle(s).display !== 'none')?.textContent.trim() || '';
                    const whenAfter = getComputedStyle(document.querySelector('.when'), '::after').content;
                    const views = {};
                    for (const vid of viewIds) {
                        views[vid] = [...document.querySelectorAll(`.v-${vid} .ly`)]
                            .filter(e => getComputedStyle(e).visibility === 'visible')
                            .map(e => e.dataset.k);
                    }
                    return {
                        tot: parseInt(csRoot.getPropertyValue('--tot'), 10),
                        days: parseInt(csRoot.getPropertyValue('--days'), 10),
                        part: parseInt(csRoot.getPropertyValue('--part'), 10),
                        gap: parseInt(csRoot.getPropertyValue('--gap'), 10),
                        counters: csBody.counterReset,
                        whenAfter,
                        note: visNote,
                        partVis: getComputedStyle(document.querySelector('.part-row')).display !== 'none',
                        minVis: getComputedStyle(document.querySelector('.min-row')).display !== 'none',
                        views,
                    };
                }""",
                view_ids,
            )
            if snap["tot"] != q["total"] or snap["days"] != q["days"] or snap["part"] != q["part_days"] or snap["gap"] != q["min_adjustment"]:
                nojs_ok = False
                nojs_detail = f"No-JS trial {trial} ({dom_ids}): css={snap} != quote={q}"
                break
            if f"tot {q['total']}" not in snap["counters"] or f"days {q['days']}" not in snap["counters"]:
                nojs_ok = False
                nojs_detail = f"No-JS trial {trial}: counters {snap['counters']!r} missing tot {q['total']} / days {q['days']}"
                break
            if snap["note"] != expected_note:
                nojs_ok = False
                nojs_detail = f"No-JS trial {trial}: note {snap['note']!r} != {expected_note!r}"
                break
            if snap["partVis"] != (q["part_days"] > 0):
                nojs_ok = False
                nojs_detail = f"No-JS trial {trial} ({dom_ids}): part-row visible={snap['partVis']} != {q['part_days'] > 0}"
                break
            if snap["minVis"] != (q["min_adjustment"] > 0):
                nojs_ok = False
                nojs_detail = f"No-JS trial {trial} ({dom_ids}): min-row visible={snap['minVis']} != {q['min_adjustment'] > 0}"
                break
            if q["days"] == 1 and "about 1 working day" not in snap["whenAfter"]:
                nojs_ok = False
                nojs_detail = f"No-JS trial {trial}: singular days ::after {snap['whenAfter']!r}"
                break
            for vid in view_ids:
                got_layers = set(snap["views"][vid])
                want_layers = _expected_layers(boxes, full_design, vid, dom_ids)
                if got_layers != want_layers:
                    nojs_ok = False
                    nojs_detail = f"No-JS trial {trial} view={vid}: layer diff {got_layers ^ want_layers}"
                    break
            if not nojs_ok:
                break
        if nojs_ok and page_nojs.locator(".walk-btn").count() and page_nojs.locator(".walk-btn").is_visible():
            nojs_ok = False
            nojs_detail = "Walk button must not be visible without JavaScript"
        add_check("random_50_nojs", nojs_ok, nojs_detail)
        ctx_nojs.close()

        # 5. Layout, no sideways scroll, 3px corner checks & real clicks at 1280 and 390
        for width, height, extra, shot_name in (
            (1280, 800, {}, "desktop-1280.png"),
            (390, 844, {"device_scale_factor": 2, "has_touch": True, "is_mobile": True}, "mobile-390.png"),
        ):
            ctx_w, pg_w = open_page(width, height, js=True, **extra)
            pg_w.screenshot(path=str(shots_dir / shot_name))
            pg_w.screenshot(path=str(shots_dir / shot_name.replace(".png", "-full.png")), full_page=True)
            overflow = pg_w.evaluate("() => document.documentElement.scrollWidth > window.innerWidth")
            add_check(
                f"no_sideways_scroll_{width}",
                not overflow,
                f"scrollWidth <= {width}" if not overflow else f"Horizontal overflow at {width}px",
            )
            ok_c, det_c = _corners_check(pg_w, f"w={width}")
            if ok_c:
                ok_c, det_c2 = _click_corner_interactions(pg_w, design, width)
                det_c = f"{det_c}; {det_c2}" if ok_c else det_c2
            add_check(f"corners_3px_{width}", ok_c, det_c)
            ctx_w.close()

        # 6. Look screenshots vs layers.compose() (median abs diff < 3) + Look-around WebGL check
        max_w = max(boxes["views"][vid]["size"][0] for vid in view_ids)
        max_h = max(boxes["views"][vid]["size"][1] for vid in view_ids)
        ctx_big, pg_big = open_page(max_w + 400, max_h + 300, js=True)
        worst_med = 0.0
        comp_ok = True
        comp_detail = ""
        for li, lk in enumerate(design.get("looks", [])):
            pg_big.evaluate(
                """([picks, groups, addons]) => {
                    for (const [g, ids] of Object.entries(groups)) {
                        const want = picks.find(p => ids.includes(p)) || ('none_' + g);
                        document.getElementById(want).checked = true;
                    }
                    for (const a of addons) {
                        document.getElementById(a).checked = picks.includes(a);
                    }
                    document.querySelector('form').dispatchEvent(new Event('change', {bubbles: true}));
                }""",
                [lk["options"], groups, addons],
            )
            pg_big.wait_for_timeout(120)
            for vid in view_ids:
                vw, vh = boxes["views"][vid]["size"]
                pg_big.add_style_tag(
                    content=(
                        f"form,.head,.folds,.tabs,.bar,.price-note{{display:none!important}}"
                        f".stage{{width:{vw}px!important;position:static!important;border-radius:0!important}}"
                        f"main{{display:block!important;max-width:none!important;padding:0!important}}"
                        f".pic{{width:{vw}px!important;height:{vh}px!important}}"
                    )
                )
                pg_big.evaluate(f"() => {{ document.getElementById('view_{vid}').checked = true; }}")
                pg_big.wait_for_timeout(120)
                png_bytes = pg_big.locator(".pic").screenshot()
                shot_bgr = cv2.imdecode(np.frombuffer(png_bytes, np.uint8), cv2.IMREAD_COLOR)
                shot_rgb = shot_bgr[:vh, :vw, ::-1].astype(np.int16)
                ref_rgb = compose(vid, lk["options"], job_dir).astype(np.int16)
                med, p95 = np.percentile(np.abs(shot_rgb - ref_rgb), [50, 95])
                worst_med = max(worst_med, med)
                if med >= 3.0 or p95 >= 4.0:
                    comp_ok = False
                    comp_detail = f"look={li} ({lk['name']}) view={vid}: median {med:.2f} (limit 3), 95th percentile {p95:.2f} (limit 4)"
                    break
            if not comp_ok:
                break
        if comp_ok:
            comp_detail = f"All {len(design.get('looks', [])) * len(view_ids)} look/view screenshots matched compose() (worst median={worst_med:.2f})"
        add_check("looks_vs_compose", comp_ok, comp_detail)

        # Verify 360 look-around canvas renders if stops exist
        if design.get("stops"):
            ctx_gl, pg_gl = open_page(1280, 800, js=True)
            pg_gl.locator("label:has(#look)").click()
            pg_gl.wait_for_timeout(400)
            gl_ok = pg_gl.evaluate(
                "() => { const c = document.querySelector('.around'); return c && c.width > 0 && c.height > 0; }"
            )
            pg_gl.screenshot(path=str(shots_dir / "around-360.png"))
            add_check("look_around_webgl", bool(gl_ok), "WebGL 360 canvas rendered" if gl_ok else "WebGL canvas failed")
            ctx_gl.close()

        # Verify walk animation plays, ends with visible pixels, and hides on second click
        ctx_wk, pg_wk = open_page(1280, 800, js=True, reduced_motion="no-preference")
        has_walk = pg_wk.evaluate("() => !!(typeof DATA !== 'undefined' && DATA.WALK)")
        if has_walk:
            walk_vid = boxes["walk"]["view"]
            btn = pg_wk.locator(".walk-btn")
            wk_ok = True
            wk_detail = ""
            if not btn.is_visible() or btn.inner_text().strip() != "Show someone walking in":
                wk_ok = False
                wk_detail = f"Unexpected initial walk button state: visible={btn.is_visible()} text={btn.inner_text()!r}"
            else:
                bbox_btn = btn.bounding_box()
                assert bbox_btn is not None
                pg_wk.mouse.click(bbox_btn["x"] + bbox_btn["width"] - 3, bbox_btn["y"] + 3)
                pg_wk.wait_for_timeout(2400)
                snap_wk = pg_wk.evaluate(
                    """vid => {
                        const b = document.querySelector('.walk-btn');
                        const cv = document.querySelector(`.v-${vid} .walk-person`);
                        if (!cv || !cv.width || !cv.height) return {text: b?.textContent, nonzero: 0};
                        const data = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
                        let nz = 0;
                        for (let i = 3; i < data.length; i += 4) if (data[i] > 10) nz++;
                        return {text: b?.textContent?.trim(), nonzero: nz, vis: getComputedStyle(cv).display};
                    }""",
                    walk_vid,
                )
                if snap_wk["text"] != "Hide the person" or snap_wk["nonzero"] <= 50 or snap_wk["vis"] != "block":
                    wk_ok = False
                    wk_detail = f"Walk end state invalid: {snap_wk}"
                else:
                    pg_wk.screenshot(path=str(shots_dir / "walk-standing.png"))
                    bbox_btn2 = btn.bounding_box()
                    assert bbox_btn2 is not None
                    pg_wk.mouse.click(bbox_btn2["x"] + 3, bbox_btn2["y"] + bbox_btn2["height"] - 3)
                    pg_wk.wait_for_timeout(100)
                    snap_clr = pg_wk.evaluate(
                        """vid => {
                            const b = document.querySelector('.walk-btn');
                            const cv = document.querySelector(`.v-${vid} .walk-person`);
                            const data = cv && cv.width ? cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data : [];
                            let nz = 0;
                            for (let i = 3; i < data.length; i += 4) if (data[i] > 10) nz++;
                            return {text: b?.textContent?.trim(), nonzero: nz, vis: cv ? getComputedStyle(cv).display : 'none'};
                        }""",
                        walk_vid,
                    )
                    if snap_clr["text"] != "Show someone walking in" or snap_clr["nonzero"] != 0 or snap_clr["vis"] != "none":
                        wk_ok = False
                        wk_detail = f"Walk hide state invalid: {snap_clr}"
                    else:
                        wk_detail = f"Walk played to standing ({snap_wk['nonzero']} px) and cleared cleanly"
            add_check("walk_animation", wk_ok, wk_detail)
        ctx_wk.close()

        ctx_big.close()
        browser.close()

    add_check(
        "no_console_errors",
        not console_errors,
        "Zero console/page errors" if not console_errors else f"{len(console_errors)} errors: {console_errors[:3]}",
    )

    overall_ok = all(c["ok"] for c in checks)
    result = {"ok": overall_ok, "checks": checks}
    (job_dir / "check.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run headless browser and PDF checks for a Room Studio job.")
    parser.add_argument("job", nargs="?", default=".", help="Path to job directory (default: .)")
    args = parser.parse_args(argv)
    res = run_checks(Path(args.job))
    for c in res["checks"]:
        mark = "PASS" if c["ok"] else "FAIL"
        print(f"[{mark}] {c['name']}: {c['detail']}")
    return 0 if res["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
