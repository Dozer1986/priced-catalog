"""Build doc/proposal.pdf (2 to 3 letter pages) for one look via headless Chromium."""
from __future__ import annotations

import argparse
import base64
import datetime
import glob
import html
import io
import json
from pathlib import Path
from typing import Any

from PIL import Image

from build_page import LOGO_SVG, font_css
from layers import compose
from price import is_final_price, load_prices, quote
from schema import validate_design


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _img_data_url(rgb_arr, max_w: int = 1200) -> str:
    im = Image.fromarray(rgb_arr, mode="RGB")
    if im.width > max_w:
        im = im.resize((max_w, round(im.height * max_w / im.width)), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=90)
    return "data:image/jpeg;base64," + _b64(buf.getvalue())


def _resolve_look(design: dict[str, Any], look_arg: str | None) -> dict[str, Any]:
    looks = design.get("looks", [])
    if not looks:
        return {"name": "Selected options", "options": []}
    if look_arg is None:
        return looks[0]
    if look_arg.isdigit():
        idx = int(look_arg)
        if 0 <= idx < len(looks):
            return looks[idx]
    for lk in looks:
        if lk["name"].lower() == look_arg.lower():
            return lk
    raise ValueError(f"Unknown look {look_arg!r}; available: {[l['name'] for l in looks]}")


def chromium_exe() -> str | None:
    hits = sorted(glob.glob("/root/.cache/ms-playwright/chromium-*/chrome-linux*/chrome"))
    return hits[-1] if hits else None


def build_pdf(job_dir: Path, look_arg: str | None = None) -> Path:
    """Render ``job_dir/doc/proposal.pdf`` for one look and return its path."""
    room = json.loads((job_dir / "room.json").read_text(encoding="utf-8"))
    design = json.loads((job_dir / "design.json").read_text(encoding="utf-8"))
    validate_design(design, room)
    prices = load_prices(job_dir)
    look = _resolve_look(design, look_arg)

    job_meta_path = job_dir / "job.json"
    job_meta = json.loads(job_meta_path.read_text(encoding="utf-8")) if job_meta_path.exists() else {}

    title = str(job_meta.get("title") or design.get("title") or "Room proposal")
    client = str(job_meta.get("client") or "").strip()
    from_name = str(job_meta.get("from") or "KAMOTec").strip()
    email = str(job_meta.get("email") or "").strip()
    good_until = str(job_meta.get("good_until") or "").strip()
    today_str = datetime.date.today().isoformat()

    q = quote(design, prices, look["options"])
    final_ok = is_final_price(room, design, look["options"])
    price_note = (
        "Final price"
        if final_ok
        else "First price. I measure the room before the final price."
    )
    days = q["days"]
    days_txt = f"about {days} working day{'s' if days != 1 else ''}" if days > 0 else "0 working days"

    views = design.get("views", [])
    view_cards: list[str] = []
    for i, v in enumerate(views):
        img_url = _img_data_url(compose(v["id"], look["options"], job_dir), max_w=1300 if i == 0 else 900)
        cls = "hero-fig" if i == 0 else "view-fig"
        view_cards.append(
            f'<figure class="{cls}"><img src="{img_url}" alt="{html.escape(v["name"])}">'
            f'<figcaption>{html.escape(v["name"])}</figcaption></figure>'
        )
    if views:
        before_url = _img_data_url(compose(views[0]["id"], [], job_dir), max_w=900)
        view_cards.append(
            f'<figure class="view-fig"><img src="{before_url}" alt="Before">'
            f'<figcaption>Before ({html.escape(views[0]["name"])})</figcaption></figure>'
        )

    rows_html = []
    for item in q["items"]:
        ptxt = "Included" if item["price"] == 0 else f'${item["price"]:,}'
        desc = f'<div class="desc">{html.escape(item["text"])}</div>' if item.get("text") else ""
        rows_html.append(
            f'<tr><td><div class="iname">{html.escape(item["name"])}</div>{desc}</td>'
            f'<td class="amt">{ptxt}</td></tr>'
        )
    if q["part_days"] > 0:
        rows_html.append(
            f'<tr><td><div class="iname">Rounding up to full days</div>'
            f'<div class="desc">Part days and drying days count as full days.</div></td>'
            f'<td class="amt">${q["part_days"]:,}</td></tr>'
        )
    if q["min_adjustment"] > 0:
        rows_html.append(
            f'<tr><td><div class="iname">Minimum visit</div>'
            f'<div class="desc">Smallest visit total applies.</div></td>'
            f'<td class="amt">${q["min_adjustment"]:,}</td></tr>'
        )

    selected_set = set(q["selected"])
    unselected = [o["name"] for o in design.get("options", []) if o["id"] not in selected_set]
    not_included = [
        "Moving personal items or appliances out of the work area before work begins.",
        "Repairs to hidden framing, drywall, plumbing, or wiring discovered after removal.",
        "City or county permit fees, if required by local code.",
    ]
    if unselected:
        not_included.insert(0, "Other design options not selected in this look: " + ", ".join(unselected) + ".")

    meta_items = []
    if client:
        meta_items.append(f"<div><dt>Prepared for</dt><dd>{html.escape(client)}</dd></div>")
    meta_items.append(f"<div><dt>Date</dt><dd>{today_str}</dd></div>")
    if good_until:
        meta_items.append(f"<div><dt>Good through</dt><dd>{html.escape(good_until)}</dd></div>")

    contact_line = " &middot; ".join(
        p for p in (html.escape(from_name), html.escape(email) if email else "") if p
    )

    hero_html = view_cards[0] if view_cards else ""
    extra_views_html = (
        f'<div class="views-grid">{"".join(view_cards[1:])}</div>' if len(view_cards) > 1 else ""
    )

    doc_html = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>{html.escape(title)} — {html.escape(look['name'])}</title>
<style>
{font_css()}
@page {{ size: letter; margin: 0.5in 0.58in; }}
* {{ box-sizing: border-box; }}
body {{ margin: 0; color: #1c2b2f; font: 400 10.5pt/1.42 "Source Sans 3", system-ui, sans-serif; }}
h1, h2 {{ font-family: Archivo, system-ui, sans-serif; margin: 0; letter-spacing: -0.015em; }}

.masthead {{
  display: flex; justify-content: space-between; align-items: center; gap: 16px;
  padding: 12px 16px; border-radius: 6px; background: #142b31; color: #f4f0e8;
  -webkit-print-color-adjust: exact; print-color-adjust: exact;
}}
.brand {{ display: flex; align-items: center; gap: 8px; font: 700 17pt/1 "Chakra Petch", sans-serif; }}
.brand svg {{ width: 28px; height: 28px; }}
.brand i {{ font-style: normal; color: #e39a6d; }}
.mast-r {{ text-align: right; font-size: 9.5pt; color: #b9c6c8; }}
.mast-r b {{ display: block; font: 700 13pt/1.15 Archivo, sans-serif; color: #f4f0e8; }}

.title-block {{ margin: 14px 0 10px; }}
.title-block h1 {{ font-size: 20pt; line-height: 1.1; }}
.meta {{
  display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 8px 16px; margin: 10px 0 12px; padding: 9px 0;
  border-top: 2px solid #142b31; border-bottom: 1px solid #c9bda9;
}}
.meta dt {{ font: 700 7.5pt/1.2 Archivo, sans-serif; text-transform: uppercase; letter-spacing: 0.08em; color: #4d5a5d; }}
.meta dd {{ margin: 2px 0 0; font-weight: 600; font-size: 10pt; }}

.summary-bar {{
  display: flex; justify-content: space-between; align-items: center; gap: 16px;
  padding: 11px 16px; margin: 10px 0 12px; border-radius: 6px;
  background: #142b31; color: #f4f0e8;
  -webkit-print-color-adjust: exact; print-color-adjust: exact;
}}
.summary-bar .tot-val {{ font: 700 22pt/1 Archivo, sans-serif; font-variant-numeric: tabular-nums; }}
.summary-bar .days-val {{ font: 600 11pt/1.2 "Source Sans 3", sans-serif; color: #f0c27c; }}
.summary-bar .note {{ font-size: 9.5pt; color: #dfe6e6; text-align: right; max-width: 320px; }}

figure {{ margin: 0; break-inside: avoid; }}
figure img {{ display: block; border-radius: 5px; border: 1px solid #c9bda9; }}
figcaption {{ margin-top: 4px; font-size: 8.8pt; font-weight: 600; color: #4d5a5d; text-align: center; }}
.hero-fig {{ text-align: center; }}
.hero-fig img {{ width: auto; max-width: 100%; max-height: 3.25in; margin: 0 auto; }}
.views-grid {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(2in, 1fr)); gap: 12px; margin-top: 8px; }}
.view-fig {{ text-align: center; }}
.view-fig img {{ width: auto; max-width: 100%; max-height: 2.15in; margin: 0 auto; }}

.page-break {{ break-before: page; }}
h2 {{ font-size: 14pt; padding-bottom: 5px; border-bottom: 2px solid #142b31; margin-bottom: 8px; }}
table.scope {{ width: 100%; border-collapse: collapse; margin-bottom: 14px; }}
table.scope td {{ padding: 7px 4px; border-bottom: 1px solid #c9bda9; vertical-align: top; }}
table.scope .iname {{ font-weight: 700; font-size: 10.5pt; }}
table.scope .desc {{ font-size: 9.3pt; color: #4d5a5d; margin-top: 1px; }}
table.scope td.amt {{
  text-align: right; white-space: nowrap; font: 700 10.5pt/1.3 Archivo, sans-serif;
  font-variant-numeric: tabular-nums; padding-left: 16px;
}}
table.scope tr.total-row td {{
  border-top: 2px solid #142b31; border-bottom: 0; padding-top: 10px;
  font: 700 13pt/1.2 Archivo, sans-serif;
}}

.excl {{ margin: 14px 0; break-inside: avoid; }}
.excl ul {{ margin: 6px 0 0; padding-left: 18px; }}
.excl li {{ margin: 4px 0; font-size: 9.8pt; color: #364549; }}

.sign-box {{
  margin-top: 18px; padding: 14px 16px; border: 1px solid #c9bda9; border-radius: 6px;
  background: #fbf7ef; break-inside: avoid;
  -webkit-print-color-adjust: exact; print-color-adjust: exact;
}}
.sign-box p {{ margin: 0 0 14px; font-size: 9.5pt; color: #4d5a5d; }}
.sign-grid {{ display: grid; grid-template-columns: 2fr 1fr; gap: 22px; margin-top: 14px; }}
.sig-line {{ border-top: 1px solid #1c2b2f; padding-top: 4px; font-size: 8.8pt; color: #4d5a5d; }}
.foot {{ margin-top: 14px; font-size: 8.8pt; color: #4d5a5d; border-top: 1px solid #c9bda9; padding-top: 8px; }}
</style>
</head>
<body>
  <header class="masthead">
    <div class="brand">{LOGO_SVG}<span>KAMO<i>Tec</i></span></div>
    <div class="mast-r">Room proposal<b>{html.escape(title)}</b></div>
  </header>

  <div class="title-block">
    <h1>{html.escape(look['name'])}</h1>
    <dl class="meta">{"".join(meta_items)}</dl>
  </div>

  {hero_html}

  <div class="summary-bar">
    <div>
      <div class="tot-val">${q['total']:,}</div>
      <div class="days-val">Estimated time: {html.escape(days_txt)}</div>
    </div>
    <div class="note">{html.escape(price_note)}<br>Includes work, materials, travel, and sales tax.</div>
  </div>

  {extra_views_html}

  <section class="page-break">
    <h2>What is included</h2>
    <table class="scope">
      <tbody>
        {"".join(rows_html)}
        <tr class="total-row">
          <td>Total ({html.escape(days_txt)})</td>
          <td class="amt">${q['total']:,}</td>
        </tr>
      </tbody>
    </table>

    <div class="excl">
      <h2>What is not included</h2>
      <ul>{"".join(f"<li>{html.escape(x)}</li>" for x in not_included)}</ul>
    </div>

    <div class="sign-box">
      <h2>Approval</h2>
      <p>{html.escape(price_note)} Signing confirms the look and scope listed above.</p>
      <div class="sign-grid">
        <div class="sig-line">Client signature</div>
        <div class="sig-line">Date</div>
      </div>
      <div class="sign-grid">
        <div class="sig-line">Printed name</div>
        <div class="sig-line">Phone or email</div>
      </div>
    </div>

    <p class="foot">{contact_line}</p>
  </section>
</body>
</html>
"""

    out_pdf = job_dir / "doc" / "proposal.pdf"
    out_pdf.parent.mkdir(parents=True, exist_ok=True)
    from playwright.sync_api import sync_playwright

    with sync_playwright() as pw:
        exe = chromium_exe()
        browser = pw.chromium.launch(executable_path=exe) if exe else pw.chromium.launch()
        page = browser.new_page()
        page.set_content(doc_html, wait_until="load")
        page.evaluate("() => document.fonts.ready")
        page.pdf(
            path=str(out_pdf),
            format="Letter",
            print_background=True,
            prefer_css_page_size=True,
        )
        browser.close()
    return out_pdf


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build doc/proposal.pdf for one look.")
    parser.add_argument("job", nargs="?", default=".", help="Path to job directory (default: .)")
    parser.add_argument("look", nargs="?", default=None, help="Look index or name (default: first look)")
    args = parser.parse_args(argv)
    out = build_pdf(Path(args.job), args.look)
    print(f"Wrote {out} ({out.stat().st_size / 1024:.1f} KB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
