import { db, mergeConflictRows, removeDoc, saveDoc, subscribeSyncStatus } from '../tracker/db';
import type { BacksplashDoc } from '../tracker/types';
import { alertUnhandled } from '../tracker/unhandled';
import { KERF, TRIM_STICK, fmtIn, layout, parseIn, trimHeight } from './layout';
import type { BsArea, BsCutout, Layout, Rect } from './layout';

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker
    .register(`${import.meta.env.BASE_URL}tracker-sw.js`, { scope: `${import.meta.env.BASE_URL}backsplash.html` })
    .catch((err) => console.error('ServiceWorker registration failed: ', err));
}
window.addEventListener('unhandledrejection', alertUnhandled);

type Field = 'name' | 'site' | 'notes' | 'spec' | 'look' | 'areas' | 'cutouts';
type Drag = { kind: 'new'; x0: number; y0: number; area: BsArea } | { kind: 'move'; item: Rect; dx: number; dy: number };

const app = document.getElementById('app')!;
const picker = document.getElementById('docs') as HTMLSelectElement;
let docs: BacksplashDoc[] = [];
let cur: BacksplashDoc | undefined;
let currentId = localStorage.getItem('backsplash-current') ?? '';
let mode: 'select' | 'area' | 'outlet' = 'select';
let selected = '';
let drag: Drag | null = null;
let frozenBox: string | null = null;
let showCuts = true;

const SNAP = 0.5;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const snap = (v: number) => Math.round(v / SNAP) * SNAP;
const uid = () => Math.random().toString(36).slice(2, 9);
const items = (): (BsArea | BsCutout)[] => [...(cur?.areas ?? []), ...(cur?.cutouts ?? [])];
const dataOf = (d: BacksplashDoc) => JSON.stringify([d.name, d.site, d.notes, d.spec, d.look, d.areas, d.cutouts]);

function template(): BacksplashDoc {
  const spec = { tileW: 6, tileH: 2.5, thickness: 0.3125, joint: 0.1875, pattern: 'running' as const, anchorX: 48, wastePct: 10 };
  const drop = spec.tileH + spec.joint;
  const none = { left: false, right: false, top: false, bottom: false };
  return {
    _id: `backsplash:${new Date().toISOString()}-${uid()}`,
    type: 'backsplash',
    name: 'Kitchen backsplash',
    site: 'Cottage',
    spec,
    look: {
      tileColor: '#f4f1ea',
      groutColor: '#c9c4ba',
      grout: 'Mapei Flexcolor CQ premixed grout',
      caulk: 'Mapei Keracaulk S sanded caulk, color matched to the grout',
      trim: 'Schluter JOLLY',
    },
    areas: [
      { id: uid(), label: 'Left counter', x: 0, y: 0, w: 36, h: 18, trim: { ...none, left: true } },
      { id: uid(), label: 'Range', x: 36, y: -drop, w: 30, h: 18 + drop, trim: { ...none, bottom: true } },
      { id: uid(), label: 'Right counter', x: 66, y: 0, w: 36, h: 18, trim: { ...none, right: true } },
    ],
    cutouts: [
      { id: uid(), label: 'Outlet', x: 16, y: 7, w: 2.25, h: 3.75 },
      { id: uid(), label: 'Outlet', x: 84, y: 7, w: 2.25, h: 3.75 },
    ],
    notes: 'Example sizes: measure the real walls and replace them.',
    createdAt: new Date().toISOString(),
  };
}

/** Saves only the changed fields, so an offline edit on another device merges field by field. */
async function save(...fields: Field[]) {
  if (!cur) return;
  const mine = cur;
  await saveDoc<BacksplashDoc>(mine._id, (current) => {
    const next = { ...(current ?? mine) } as Record<Field, unknown>;
    for (const f of fields) next[f] = structuredClone(mine[f]);
    return next as unknown as BacksplashDoc;
  });
}

async function reload() {
  const res = await db.allDocs({ include_docs: true, conflicts: true, startkey: 'backsplash:', endkey: 'backsplash:\ufff0' });
  mergeConflictRows(res.rows);
  docs = res.rows.map((r) => r.doc as unknown as BacksplashDoc).sort((a, b) => a.name.localeCompare(b.name));
  if (drag) return;
  const fresh = docs.find((d) => d._id === currentId) ?? docs[0];
  // Our own save echoes back here: keep the working copy (the open editor holds its objects) and the form's focus.
  const same = fresh && cur && fresh._id === cur._id && dataOf(fresh) === dataOf(cur);
  if (!same) cur = fresh ? structuredClone(fresh) : undefined;
  if (cur) currentId = cur._id;
  picker.innerHTML = docs.map((d) => `<option value="${esc(d._id)}"${d._id === currentId ? ' selected' : ''}>${esc(d.name || '(unnamed)')} · ${esc(d.site)}</option>`).join('');
  if (!same) renderAll();
}

// ---------- drawing ----------

function bounds(margin: number): string {
  const rs = items();
  const x0 = Math.min(0, ...rs.map((r) => r.x)) - margin;
  const x1 = Math.max(48, ...rs.map((r) => r.x + r.w)) + margin;
  const y0 = Math.min(-3, ...rs.map((r) => r.y)) - margin;
  const y1 = Math.max(18, ...rs.map((r) => r.y + r.h)) + margin;
  return `${x0} ${-y1} ${x1 - x0} ${y1 - y0}`;
}

const rect = (r: Rect, attrs: string) => `<rect x="${r.x}" y="${-(r.y + r.h)}" width="${r.w}" height="${r.h}" ${attrs}/>`;

function trimLines(a: BsArea, color: string, width: number): string {
  const { x, y, w, h, trim } = a;
  const seg = (x1: number, y1: number, x2: number, y2: number) => `<line x1="${x1}" y1="${-y1}" x2="${x2}" y2="${-y2}" stroke="${color}" stroke-width="${width}" stroke-linecap="square"/>`;
  return [trim.left && seg(x, y, x, y + h), trim.right && seg(x + w, y, x + w, y + h), trim.top && seg(x, y + h, x + w, y + h), trim.bottom && seg(x, y, x + w, y)].filter(Boolean).join('');
}

function tiles(lay: Layout, fill: string, cuts: boolean): string {
  return lay.pieces
    .map((p, i) => {
      const shade = ((i * 7919) % 13) / 13; // fixed per tile so the picture doesn't flicker
      const tint = cuts && !p.full ? `fill="#ff9d3b" fill-opacity="0.45"` : `fill="${shade > 0.5 ? '#000' : '#fff'}" fill-opacity="${(Math.abs(shade - 0.5) * 0.12).toFixed(3)}"`;
      // A plain piece drawn as one rect: per-part rects leave an anti-aliased seam where two areas meet.
      return (p.notched ? p.parts : [p]).map((q) => rect(q, `fill="${fill}"`) + rect(q, tint)).join('');
    })
    .join('');
}

function finalSvg(lay: Layout, size?: { w: number; h: number }): string {
  if (!cur) return '';
  const { look } = cur;
  const box = bounds(4);
  const parts = [
    `<rect x="-1000" y="-1000" width="3000" height="3000" fill="#e8e2d6"/>`,
    // countertop slab under the areas that sit on the counter
    ...cur.areas.filter((a) => a.y >= -1e-6).map((a) => rect({ x: a.x, y: a.y - 1.5, w: a.w, h: 1.5 }, 'fill="#4a4e52"')),
    ...cur.areas.map((a) => rect(a, `fill="${esc(look.groutColor)}"`)),
    tiles(lay, esc(look.tileColor), showCuts),
    ...cur.cutouts.map((c) => {
      const plate = { x: c.x + c.w / 2 - 1.375, y: c.y + c.h / 2 - 2.25, w: 2.75, h: 4.5 };
      const outlet = (dy: number) => rect({ x: c.x + c.w / 2 - 0.65, y: c.y + c.h / 2 + dy, w: 1.3, h: 1.6 }, 'fill="#f2f2f0" stroke="#999" stroke-width="0.04" rx="0.2"');
      return rect(plate, 'fill="#fafaf8" stroke="#aaa" stroke-width="0.05" rx="0.15"') + outlet(0.15) + outlet(-1.75);
    }),
    ...cur.areas.map((a) => trimLines(a, '#b9bec4', 0.35)),
  ];
  const dims = size ? ` width="${size.w}" height="${size.h}"` : '';
  return `<svg id="final" xmlns="http://www.w3.org/2000/svg" viewBox="${box}"${dims} preserveAspectRatio="xMidYMid meet">${parts.join('')}</svg>`;
}

function sketchSvg(lay: Layout): string {
  if (!cur) return '';
  const box = frozenBox ?? bounds(12);
  const [bx, by, bw, bh] = box.split(' ').map(Number) as [number, number, number, number];
  const grid: string[] = [];
  for (let x = Math.ceil(bx / 6) * 6; x < bx + bw; x += 6) grid.push(`<line x1="${x}" y1="${by}" x2="${x}" y2="${by + bh}" stroke="#1e2733" stroke-width="${x % 12 ? 0.05 : 0.1}"/>`);
  for (let y = Math.ceil(by / 6) * 6; y < by + bh; y += 6) grid.push(`<line x1="${bx}" y1="${y}" x2="${bx + bw}" y2="${y}" stroke="#1e2733" stroke-width="${y % 12 ? 0.05 : 0.1}"/>`);
  const label = (r: Rect, text: string, sub: string) =>
    `<text x="${r.x + r.w / 2}" y="${-(r.y + r.h / 2)}" font-size="2" text-anchor="middle" fill="#e8edf2" style="pointer-events:none">${esc(text)}<tspan x="${r.x + r.w / 2}" dy="2.4" font-size="1.6" fill="#b0bec5">${esc(sub)}</tspan></text>`;
  const areas = [...cur.areas, ...(drag?.kind === 'new' ? [drag.area] : [])];
  return `<svg id="sketch" xmlns="http://www.w3.org/2000/svg" viewBox="${box}">${grid.join('')}
    <line x1="${bx}" y1="0" x2="${bx + bw}" y2="0" stroke="#5a6a7e" stroke-width="0.15" stroke-dasharray="1 0.6"/>
    <text x="${bx + 1}" y="1.8" font-size="1.5" fill="#5a6a7e">countertop</text>
    <g opacity="0.35">${tiles(lay, '#8a96a3', false)}</g>
    ${areas.map((a) => rect(a, `data-id="${a.id}" fill="#00e5a0" fill-opacity="0.12" stroke="${a.id === selected ? '#00e5a0' : '#5a6a7e'}" stroke-width="${a.id === selected ? 0.35 : 0.15}" style="cursor:move"`) + trimLines(a, '#e8edf2', 0.5) + label(a, a.label, `${fmtIn(a.w)} × ${fmtIn(a.h)}`)).join('')}
    ${cur.cutouts.map((c) => rect(c, `data-id="${c.id}" fill="#ff6b6b" fill-opacity="0.3" stroke="${c.id === selected ? '#fff' : '#ff6b6b'}" stroke-width="0.2" style="cursor:move"`)).join('')}
  </svg>`;
}

// ---------- outputs ----------

function cutList(lay: Layout): string {
  if (!cur) return '';
  const { spec, look } = cur;
  const stickPlan = lay.trimSticks.map((s, i) => `<li>Stick ${i + 1}: ${s.map(fmtIn).join(' + ')}</li>`).join('');
  return `
    <p><b>${lay.sqft.toFixed(1)} sq ft</b> of tile. ${lay.fullTiles} full tiles + ${lay.cutPieces} cut pieces
      (cuts paired from shared tiles where they fit) = <b>${lay.tilesUsed} tiles</b>.
      With ${spec.wastePct}% extra: <b>buy ${lay.tilesToBuy} tiles</b> (${fmtIn(spec.tileW)} × ${fmtIn(spec.tileH)}).</p>
    ${lay.warnings.length ? `<ul>${lay.warnings.map((w) => `<li class="bad">${esc(w)}</li>`).join('')}</ul>` : ''}
    <table><thead><tr><th>Cut to (W × H)</th><th>Qty</th><th>Note</th></tr></thead><tbody>
      <tr><td>${fmtIn(spec.tileW)} × ${fmtIn(spec.tileH)} (full)</td><td>${lay.fullTiles}</td><td>no cut</td></tr>
      ${lay.groups.map((g) => `<tr><td>${fmtIn(g.w)} × ${fmtIn(g.h)}</td><td>${g.count}</td><td>${esc(g.note)}</td></tr>`).join('')}
    </tbody></table>
    <p class="muted">Cut sizes are rounded down to the 1/16". Each size already leaves the ${fmtIn(spec.joint)} joint at counters, walls, cabinets and trim.</p>
    <h2>Materials</h2>
    <table><tbody>
      <tr><td>${esc(look.trim)} edge trim, ${trimHeight(spec.thickness)} height</td>
        <td>${lay.trimSticks.length} × 8' 2-1/2" stick${lay.trimSticks.length === 1 ? '' : 's'} (${(lay.trimSegments.reduce((s, v) => s + v, 0) / 12).toFixed(1)} ft)</td></tr>
      <tr><td>${esc(look.grout)}</td><td>${lay.groutGallons} × 1 gal pail (~${Math.round(lay.groutCubicInches)} in³ needed, incl. 20% extra)</td></tr>
      <tr><td>${esc(look.caulk)}</td><td>${lay.caulkTubes} × 10.5 oz tube${lay.caulkTubes === 1 ? '' : 's'} (${(lay.caulkInches / 12).toFixed(1)} ft of joint)</td></tr>
    </tbody></table>
    ${stickPlan ? `<p class="muted">Trim cuts (${fmtIn(KERF)} kerf, ${fmtIn(TRIM_STICK)} sticks; miter outside corners):</p><ul>${stickPlan}</ul>` : ''}`;
}

function refresh() {
  if (!cur) return;
  const lay = layout(cur.spec, cur.areas, cur.cutouts);
  document.getElementById('sketch-wrap')!.innerHTML = sketchSvg(lay);
  if (drag) return;
  document.getElementById('final-wrap')!.innerHTML = finalSvg(lay);
  document.getElementById('cuts')!.innerHTML = cutList(lay);
}

// ---------- form ----------

const tape = (key: string, label: string, v: number) => `<label>${label}<input data-tape="${key}" value="${esc(fmtIn(v).replace('"', ''))}" inputmode="decimal"></label>`;

function editor(): string {
  const it = items().find((i) => i.id === selected);
  if (!it) return '<p class="muted">Tap an area or outlet to edit it. Draw area: drag a box. Lengths take 36, 36.5 or 36-1/2.</p>';
  const area = 'trim' in it ? it : null;
  return `<div class="grid">
      <label>Label<input data-item="label" value="${esc(it.label)}"></label>
      ${tape('x', 'Left (x)', it.x)}${tape('y', 'Bottom (y, from counter)', it.y)}${tape('w', 'Width', it.w)}${tape('h', 'Height', it.h)}
    </div>
    ${area ? `<div class="checks">Schluter trim on: ${(['left', 'right', 'top', 'bottom'] as const).map((s) => `<label><input type="checkbox" data-trim="${s}"${area.trim[s] ? ' checked' : ''}>${s}</label>`).join('')}
      <div class="muted">Edges without trim get caulk (countertop, side walls, under cabinets).</div></div>` : ''}
    <div class="actions"><button class="del" id="del-item">Remove</button></div>`;
}

function renderAll() {
  if (!cur) {
    app.innerHTML = '<section><p>No backsplash yet.</p><button class="primary" id="first">New backsplash</button></section>';
    document.getElementById('first')!.onclick = newDoc;
    return;
  }
  const { spec, look } = cur;
  app.innerHTML = `
    <section class="no-print"><div class="grid">
      <label>Name<input data-doc="name" value="${esc(cur.name)}"></label>
      <label>Site<input data-doc="site" value="${esc(cur.site)}"></label>
    </div><label>Notes<textarea data-doc="notes" rows="2">${esc(cur.notes)}</textarea></label></section>
    <section class="no-print"><h2>1 · Sketch</h2>
      <div class="actions">
        ${(['select', 'area', 'outlet'] as const).map((m) => `<button data-mode="${m}" class="${mode === m ? 'on' : ''}">${{ select: 'Select / move', area: 'Draw area', outlet: 'Place outlet' }[m]}</button>`).join('')}
        <button id="add-range">Add range (1 tile below counter)</button>
      </div>
      <div id="sketch-wrap"></div>
      <div id="editor">${editor()}</div>
    </section>
    <section class="no-print"><h2>2 · Tile and materials</h2><div class="grid">
      ${tape('tileW', 'Tile width', spec.tileW)}${tape('tileH', 'Tile height', spec.tileH)}
      ${tape('thickness', 'Tile thickness', spec.thickness)}${tape('joint', 'Grout joint', spec.joint)}
      <label>Pattern<select data-spec="pattern"><option value="running"${spec.pattern === 'running' ? ' selected' : ''}>Running bond (1/2 offset)</option><option value="stacked"${spec.pattern === 'stacked' ? ' selected' : ''}>Stacked</option></select></label>
      ${tape('anchorX', 'Tile start x (course 1)', spec.anchorX)}
      <label>Extra for waste %<input data-spec="wastePct" type="number" min="0" value="${spec.wastePct}"></label>
      <label>&nbsp;<button id="center">Center a tile on the range</button></label>
      <label>Tile color<input type="color" data-look="tileColor" value="${esc(look.tileColor)}"></label>
      <label>Grout color<input type="color" data-look="groutColor" value="${esc(look.groutColor)}"></label>
    </div>
      <label>Grout<input data-look="grout" value="${esc(look.grout)}"></label>
      <label>Caulk<input data-look="caulk" value="${esc(look.caulk)}"></label>
      <label>Edge trim<input data-look="trim" value="${esc(look.trim)}"></label>
    </section>
    <section><h2>3 · Finished look: ${esc(cur.name)}</h2>
      <div class="actions"><label style="display:inline"><input type="checkbox" id="show-cuts"${showCuts ? ' checked' : ''}>Highlight cut pieces</label>
        <button id="png">Save picture (PNG)</button><button id="print">Print cut list</button></div>
      <div id="final-wrap"></div>
    </section>
    <section><h2>4 · Cut list</h2><div id="cuts"></div></section>`;
  wire();
  refresh();
}

function rerenderEditor() {
  document.getElementById('editor')!.innerHTML = editor();
  wireEditor();
}

function wireEditor() {
  const it = items().find((i) => i.id === selected);
  if (!it) return;
  const field: Field = 'trim' in it ? 'areas' : 'cutouts';
  app.querySelectorAll<HTMLInputElement>('#editor [data-tape]').forEach((el) => {
    el.onchange = () => {
      const v = parseIn(el.value);
      const key = el.dataset.tape as 'x' | 'y' | 'w' | 'h';
      if (!Number.isFinite(v) || ((key === 'w' || key === 'h') && v <= 0)) return void (el.style.borderColor = '#ff6b6b');
      el.style.borderColor = '';
      it[key] = v;
      void save(field);
      refresh();
    };
  });
  const labelInput = app.querySelector<HTMLInputElement>('#editor [data-item="label"]')!;
  labelInput.onchange = () => {
    it.label = labelInput.value;
    void save(field);
    refresh();
  };
  app.querySelectorAll<HTMLInputElement>('#editor [data-trim]').forEach((el) => {
    el.onchange = () => {
      (it as BsArea).trim[el.dataset.trim as keyof BsArea['trim']] = el.checked;
      void save('areas');
      refresh();
    };
  });
  document.getElementById('del-item')!.onclick = () => {
    if (!cur) return;
    cur.areas = cur.areas.filter((a) => a.id !== selected);
    cur.cutouts = cur.cutouts.filter((c) => c.id !== selected);
    selected = '';
    void save('areas', 'cutouts');
    rerenderEditor();
    refresh();
  };
}

function wire() {
  if (!cur) return;
  const doc = cur;
  app.querySelectorAll<HTMLInputElement>('[data-doc]').forEach((el) => {
    el.onchange = () => {
      const key = el.dataset.doc as 'name' | 'site' | 'notes';
      doc[key] = el.value;
      void save(key);
    };
  });
  app.querySelectorAll<HTMLInputElement>('[data-tape]').forEach((el) => {
    if (el.closest('#editor')) return;
    el.onchange = () => {
      const v = parseIn(el.value);
      const key = el.dataset.tape as 'tileW' | 'tileH' | 'thickness' | 'joint' | 'anchorX';
      if (!Number.isFinite(v) || (key !== 'anchorX' && v < 0) || ((key === 'tileW' || key === 'tileH') && v === 0)) return void (el.style.borderColor = '#ff6b6b');
      el.style.borderColor = '';
      doc.spec[key] = v;
      void save('spec');
      refresh();
    };
  });
  app.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-spec]').forEach((el) => {
    el.onchange = () => {
      if (el.dataset.spec === 'pattern') doc.spec.pattern = el.value as 'running' | 'stacked';
      else doc.spec.wastePct = Math.max(0, Number(el.value) || 0);
      void save('spec');
      refresh();
    };
  });
  app.querySelectorAll<HTMLInputElement>('[data-look]').forEach((el) => {
    el.oninput = () => {
      doc.look[el.dataset.look as keyof BacksplashDoc['look']] = el.value;
      refresh();
    };
    el.onchange = () => void save('look');
  });
  app.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((b) => {
    b.onclick = () => {
      mode = b.dataset.mode as typeof mode;
      app.querySelectorAll('[data-mode]').forEach((x) => x.classList.toggle('on', x === b));
    };
  });
  document.getElementById('add-range')!.onclick = () => {
    const drop = doc.spec.tileH + doc.spec.joint;
    const top = Math.max(18, ...doc.areas.map((a) => a.y + a.h));
    const x = Math.max(0, ...doc.areas.map((a) => a.x + a.w));
    const range: BsArea = { id: uid(), label: 'Range', x, y: -drop, w: 30, h: top + drop, trim: { left: false, right: false, top: false, bottom: true } };
    doc.areas.push(range);
    selected = range.id;
    void save('areas');
    rerenderEditor();
    refresh();
  };
  document.getElementById('center')!.onclick = () => {
    const range = doc.areas.find((a) => /range|stove/i.test(a.label)) ?? [...doc.areas].sort((a, b) => a.y - b.y)[0];
    if (!range) return;
    doc.spec.anchorX = range.x + range.w / 2 - doc.spec.tileW / 2;
    void save('spec');
    renderAll();
  };
  (document.getElementById('show-cuts') as HTMLInputElement).onchange = (e) => {
    showCuts = (e.target as HTMLInputElement).checked;
    refresh();
  };
  document.getElementById('png')!.onclick = () => void savePng();
  document.getElementById('print')!.onclick = () => window.print();
  wireSketch();
  wireEditor();
}

// ---------- sketch pointer ----------

function wireSketch() {
  const wrap = document.getElementById('sketch-wrap')!;
  const pt = (e: PointerEvent) => {
    const svg = wrap.querySelector('svg')!;
    const m = svg.getScreenCTM()!.inverse();
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m);
    return { x: snap(p.x), y: snap(-p.y) };
  };
  wrap.onpointerdown = (e) => {
    if (!cur) return;
    const p = pt(e);
    const id = (e.target as Element).getAttribute('data-id');
    if (mode === 'outlet') {
      const c: BsCutout = { id: uid(), label: 'Outlet', x: p.x - 1.125, y: p.y - 1.875, w: 2.25, h: 3.75 };
      cur.cutouts.push(c);
      selected = c.id;
      void save('cutouts');
    } else if (mode === 'area') {
      const area: BsArea = { id: uid(), label: 'Area', x: p.x, y: p.y, w: 0, h: 0, trim: { left: false, right: false, top: false, bottom: false } };
      drag = { kind: 'new', x0: p.x, y0: p.y, area };
    } else {
      const it = items().find((i) => i.id === id);
      selected = it?.id ?? '';
      if (it) drag = { kind: 'move', item: it, dx: p.x - it.x, dy: p.y - it.y };
    }
    if (drag) {
      frozenBox = bounds(12);
      wrap.setPointerCapture(e.pointerId);
    }
    rerenderEditor();
    refresh();
  };
  wrap.onpointermove = (e) => {
    if (!drag) return;
    const p = pt(e);
    if (drag.kind === 'new') Object.assign(drag.area, { x: Math.min(p.x, drag.x0), y: Math.min(p.y, drag.y0), w: Math.abs(p.x - drag.x0), h: Math.abs(p.y - drag.y0) });
    else Object.assign(drag.item, { x: p.x - drag.dx, y: p.y - drag.dy });
    refresh();
  };
  wrap.onpointerup = wrap.onpointercancel = () => {
    if (!drag || !cur) return;
    const done = drag;
    drag = null;
    frozenBox = null;
    if (done.kind === 'new' && done.area.w >= 1 && done.area.h >= 1) {
      cur.areas.push(done.area);
      selected = done.area.id;
      void save('areas');
    } else if (done.kind === 'move') void save('trim' in done.item ? 'areas' : 'cutouts');
    rerenderEditor();
    refresh();
  };
}

// ---------- header ----------

async function newDoc() {
  const d = template();
  const name = prompt('Name this backsplash', d.name);
  if (name === null) return;
  d.name = name || d.name;
  currentId = d._id;
  localStorage.setItem('backsplash-current', currentId);
  await saveDoc<BacksplashDoc>(d._id, () => d);
}

async function savePng() {
  if (!cur) return;
  const [, , bw, bh] = bounds(4).split(' ').map(Number) as [number, number, number, number];
  const scale = 2000 / bw; // ~2000 px wide whatever the wall length
  const svg = finalSvg(layout(cur.spec, cur.areas, cur.cutouts), { w: Math.round(bw * scale), h: Math.round(bh * scale) });
  const img = new Image();
  img.src = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  await img.decode();
  const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
  canvas.getContext('2d')!.drawImage(img, 0, 0);
  URL.revokeObjectURL(img.src);
  const a = Object.assign(document.createElement('a'), { href: canvas.toDataURL('image/png'), download: `${cur.name || 'backsplash'}.png` });
  a.click();
}

picker.onchange = () => {
  currentId = picker.value;
  localStorage.setItem('backsplash-current', currentId);
  selected = '';
  cur = undefined;
  void reload();
};
document.getElementById('new')!.onclick = () => void newDoc();
document.getElementById('delete')!.onclick = async () => {
  if (!cur || !confirm(`Delete "${cur.name}"?`)) return;
  await removeDoc(cur._id);
  currentId = '';
  cur = undefined;
};
subscribeSyncStatus((s) => (document.getElementById('sync')!.textContent = s));
db.changes({ since: 'now', live: true }).on('change', () => void reload());
void reload();
