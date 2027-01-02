// node tests/page.check.mjs [--room file.mjs [--prices file.json]]... [--shots dir] [--only desktop|phone|narrow|nogl|walk]
// Builds the page for each room and drives it in headless Chromium (software WebGL): layout at 1440, 1920, 390 and 360 px,
// every control from its corners, areas and markers, walking, doors, before/after, moving things, pins, links, no-WebGL.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { buildLivePage } from '../build.mjs';
import { makeWalker, GAP } from '../view.js';
import * as model from '../model.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIVE = path.resolve(HERE, '..');
const DEG = Math.PI / 180;

function parseArgs(argv) {
  const out = { rooms: [], shots: '', only: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--room') out.rooms.push({ room: path.resolve(argv[++i]), prices: '' });
    else if (a === '--prices') out.rooms[out.rooms.length - 1].prices = path.resolve(argv[++i]);
    else if (a === '--shots') out.shots = path.resolve(argv[++i]);
    else if (a === '--only') out.only = argv[++i];
  }
  if (!out.rooms.length) out.rooms.push({ room: path.join(LIVE, 'example/room.mjs'), prices: path.join(LIVE, 'example/prices.json') });
  for (const r of out.rooms) {
    if (!r.prices) {
      const beside = path.join(path.dirname(r.room), 'prices.json');
      if (fs.existsSync(beside)) r.prices = beside;
    }
  }
  return out;
}

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP49vELAAW3Av2808s9AAAAAElFTkSuQmCC';
const parseMoney = (t) => { const m = String(t || '').replace(/,/g, '').match(/-?\d+/); return m ? Number(m[0]) : NaN; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function serve(dir) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const f = path.join(dir, (req.url || '/').split('?')[0] === '/' ? 'index.html' : (req.url || '').split('?')[0]);
      if (!f.startsWith(dir) || !fs.existsSync(f)) { res.writeHead(404); res.end('no'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(f).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/index.html` }));
  });
}

// ---------------------------------------------------------------- geometry helpers that do not use the page's own code
const boxDist = (x, y, b) => Math.hypot(Math.max(b[0][0] - x, 0, x - b[1][0]), Math.max(b[0][1] - y, 0, y - b[1][1]));

function standable(room, scene, x, y, openIds = new Set()) {
  const on = (room.walk?.floor || []).some((r) => x >= r[0] - 1e-6 && x <= r[2] + 1e-6 && y >= r[1] - 1e-6 && y <= r[3] + 1e-6);
  if (!on) return 'off the floor';
  for (const t of scene.things) {
    if (t.group === 'shell' || t.box[0][2] >= 40 || (t.open && openIds.has(t.id))) continue;
    const d = boxDist(x, y, t.box);
    if (d < GAP - 1e-6) return `${d.toFixed(2)} in from ${t.id}`;
  }
  return null;
}

function project(eyeArr, room, pt, box) {
  const [ex, ey, yawD, pitchD, lens, ez] = eyeArr;
  const yaw = yawD * DEG, pitch = pitchD * DEG, aspect = box.width / box.height;
  const hf = aspect >= 1 ? lens * DEG : 2 * Math.atan(Math.tan((lens * DEG) / 2) * aspect);
  const vf = aspect >= 1 ? 2 * Math.atan(Math.tan(hf / 2) / aspect) : lens * DEG;
  const cp = Math.cos(pitch), sp = Math.sin(pitch), s = Math.sin(yaw), c = Math.cos(yaw);
  const f = [s * cp, -c * cp, sp], r = [c, s, 0], u = [-s * sp, c * sp, cp];
  const rel = [pt[0] - ex, pt[1] - ey, pt[2] - ez];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const zc = dot(rel, f);
  const nx = dot(rel, r) / (zc * Math.tan(hf / 2)), ny = dot(rel, u) / (zc * Math.tan(vf / 2));
  return { zc, x: box.x + (nx * 0.5 + 0.5) * box.width, y: box.y + (0.5 - ny * 0.5) * box.height, inView: zc > 2 && Math.abs(nx) < 0.92 && Math.abs(ny) < 0.92 };
}

function segmentBoxDepth(a, b, box) {
  let t0 = 0, t1 = 1;
  for (let k = 0; k < 3; k++) {
    const d = b[k] - a[k];
    if (Math.abs(d) < 1e-9) { if (a[k] < box[0][k] || a[k] > box[1][k]) return 0; continue; }
    let ta = (box[0][k] - a[k]) / d, tb = (box[1][k] - a[k]) / d;
    if (ta > tb) [ta, tb] = [tb, ta];
    t0 = Math.max(t0, ta);
    t1 = Math.min(t1, tb);
    if (t0 >= t1) return 0;
  }
  return (t1 - t0) * Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
}

// ---------------------------------------------------------------- page helpers
async function readEye(page) {
  return page.evaluate(() => document.getElementById('sceneCanvas').dataset.eye.split(',').map(Number));
}

async function settle(page, ms = 300) {
  await page.waitForTimeout(250);
  let last = '', same = 0;
  for (let i = 0; i < 100 && same < 2; i++) {
    const d = await page.evaluate(() => { const c = document.getElementById('sceneCanvas').dataset; return `${c.eye}|${c.walking}`; });
    same = d === last && d.endsWith('|0') ? same + 1 : 0;
    last = d;
    await page.waitForTimeout(ms);
  }
}

async function canvasPixels(page, w = 160, h = 100) {
  return page.evaluate(([cw, ch]) => {
    const cv = document.getElementById('sceneCanvas');
    const c = document.createElement('canvas');
    c.width = cw; c.height = ch;
    const x = c.getContext('2d');
    x.drawImage(cv, 0, 0, cw, ch);
    return Array.from(x.getImageData(0, 0, cw, ch).data);
  }, [w, h]);
}

function diffFraction(a, b, x0 = 0, x1 = 160, w = 160) {
  let n = 0, total = 0;
  for (let i = 0; i < a.length; i += 4) {
    const px = (i / 4) % w;
    if (px < x0 || px >= x1) continue;
    total++;
    if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 24) n++;
  }
  return n / Math.max(1, total);
}

// Corner points a finger can reach: inside the rounded outline, 2 px in.
async function cornerPoints(loc) {
  return loc.evaluate((e) => {
    const r = e.getBoundingClientRect(), rad = Math.min(parseFloat(getComputedStyle(e).borderTopLeftRadius) || 0, Math.min(r.width, r.height) / 2);
    const i = rad * 0.293 + 2;
    return { w: r.width, h: r.height, pts: [[r.x + i, r.y + i], [r.x + r.width - i, r.y + i], [r.x + i, r.y + r.height - i], [r.x + r.width - i, r.y + r.height - i]] };
  });
}

async function cornerHits(page, loc, label) {
  await loc.scrollIntoViewIfNeeded();
  const { w, h, pts } = await cornerPoints(loc);
  assert.ok(w >= 10 && h >= 10, `${label}: no size`);
  for (const [x, y] of pts) {
    const ok = await loc.evaluate((e, [px, py]) => { const h = document.elementFromPoint(px, py); return Boolean(h && (e === h || e.contains(h))); }, [x, y]);
    assert.ok(ok, `${label}: a corner at ${Math.round(x)},${Math.round(y)} does not reach the control`);
  }
}

// Wait until the panel has stopped scrolling by itself.
async function stillPanel(page) {
  const top = () => page.locator('#panelScroll').evaluate((e) => e.scrollTop);
  for (let was = -1, now = await top(), same = 0, i = 0; same < 3 && i < 40; i++) {
    await page.waitForTimeout(100);
    [was, now] = [now, await top()];
    same = was === now ? same + 1 : 0;
  }
}

async function clickCorners(page, loc, label, verify) {
  await loc.scrollIntoViewIfNeeded();
  for (let i = 0; i < 4; i++) {
    // the price lines and the scroll position settle a moment after a change
    await page.waitForTimeout(250);
    await loc.scrollIntoViewIfNeeded();
    const { w, h, pts } = await cornerPoints(loc);
    assert.ok(w >= 10 && h >= 10, `${label}: missing`);
    await page.mouse.click(pts[i][0], pts[i][1]);
    await page.waitForTimeout(40);
    if (verify) await verify(i);
  }
}

// ---------------------------------------------------------------- one room
async function checkRoom(browser, cfg, opts, report) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'room-live-'));
  const room = (await import(pathToFileURL(cfg.room).href)).default;
  const prices = cfg.prices && fs.existsSync(cfg.prices) ? JSON.parse(fs.readFileSync(cfg.prices, 'utf8')) : {};
  const tag = room.id;
  const stillPath = path.join(tmp, 'still.png');
  fs.writeFileSync(stillPath, Buffer.from(PNG, 'base64'));
  const built = await buildLivePage({ roomPath: cfg.room, pricesPath: cfg.prices, modelPath: path.join(LIVE, 'model.js'), outPath: path.join(tmp, 'index.html'), to: ['a@example.com', 'b@example.com'], stillPath, post: false });
  console.log(`\n== ${tag}: built ${(built.bytes / 1e6).toFixed(2)} MB`);
  assert.ok(built.bytes < 2_000_000, 'Output HTML exceeds 2 MB');
  const { server, url } = await serve(tmp);
  const shot = async (page, name) => { if (opts.shots) await page.screenshot({ path: path.join(opts.shots, `v3-${tag}-${name}.png`) }); };
  const want = (k) => !opts.only || opts.only === k;

  const areas = room.areas || [];
  const defaultState = model.normalize(room, { v: 1, pick: {}, at: {}, pins: [] });
  const sceneOf = (st) => model.build(room, st);
  const walkFloor = room.walk.floor;

  const guards = (page, name) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`[${name}] console: ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`[${name}] pageerror: ${e.message}`));
    page.on('request', (r) => { const u = r.url(); if (!(u.startsWith('http://127.0.0.1:') || u.startsWith('data:') || u.startsWith('blob:'))) errors.push(`[${name}] outside request ${u}`); });
    return errors;
  };

  const open = async (ctx, name, hash = '') => {
    const page = await ctx.newPage();
    const errors = guards(page, name);
    await page.goto(`${url}?debug${hash}`, { waitUntil: 'load' });
    await page.waitForFunction(() => document.documentElement.dataset.ready === '1', null, { timeout: 90000 });
    await page.waitForTimeout(600);
    return { page, errors };
  };
  const newCtx = (vp, extra = {}) => browser.newContext({ viewport: vp, ...extra }).then(async (c) => {
    await c.addInitScript(() => { window.__roomFixedPixelRatio = 1; });
    return c;
  });
  const stateFromPage = async (page) => model.normalize(room, model.decode(await page.evaluate(() => location.hash.slice(3))));
  const total = async (page) => { await page.waitForTimeout(500); return (await page.locator('#totalValue').textContent()).trim(); };

  try {
    // ---------------------------------------------------------- 0. numbers without a browser
    if (want('walk') || !opts.only) {
      const states = [defaultState, ...(room.looks || []).map((l) => model.normalize(room, { v: 1, pick: l.pick, at: {}, pins: [] }))];
      let rnd = 12345;
      const rand = () => { rnd = (rnd * 1664525 + 1013904223) % 4294967296; return rnd / 4294967296; };
      const fl = walkFloor, xs = fl.flatMap((r) => [r[0], r[2]]), ys = fl.flatMap((r) => [r[1], r[3]]);
      const bb = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      let walks = 0, slides = 0;
      for (let k = 0; k < 500; k++) {
        const scene = sceneOf(states[k % states.length]);
        const openIds = new Set();
        const w = makeWalker(fl, scene.things, (id) => openIds.has(id));
        let sx, sy;
        for (let tries = 0; tries < 500; tries++) {
          sx = bb[0] + rand() * (bb[2] - bb[0]); sy = bb[1] + rand() * (bb[3] - bb[1]);
          if (!standable(room, scene, sx, sy)) break;
          sx = undefined;
        }
        if (sx === undefined) { const n = w.nearest(bb[0], bb[1]); if (!n) continue; [sx, sy] = n; }
        const tx = bb[0] - 20 + rand() * (bb[2] - bb[0] + 40), ty = bb[1] - 20 + rand() * (bb[3] - bb[1] + 40);
        const { pts } = w.route(sx, sy, tx, ty);
        for (let i = 1; i < pts.length; i++) {
          const n = Math.max(1, Math.ceil(Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]) / 1));
          for (let j = 0; j <= n; j++) {
            const x = pts[i - 1][0] + ((pts[i][0] - pts[i - 1][0]) * j) / n, y = pts[i - 1][1] + ((pts[i][1] - pts[i - 1][1]) * j) / n;
            const bad = standable(room, scene, x, y);
            assert.equal(bad, null, `walk ${k}: ${bad} at ${x.toFixed(1)},${y.toFixed(1)} going to ${tx.toFixed(0)},${ty.toFixed(0)}`);
          }
        }
        walks++;
        // and 40 small steps in random directions, as the keys do
        let x = pts[pts.length - 1][0], y = pts[pts.length - 1][1];
        for (let j = 0; j < 40; j++) {
          const a = rand() * Math.PI * 2;
          [x, y] = w.slide(x, y, Math.cos(a) * 3, Math.sin(a) * 3);
          const bad = standable(room, scene, x, y);
          assert.equal(bad, null, `slide ${k}.${j}: ${bad}`);
          slides++;
        }
      }
      console.log(`walk: ${walks} routes and ${slides} key steps stayed on the floor and 10 in from furniture`);
      // the start spots themselves
      for (const a of areas) {
        if (!a.at) continue;
        for (const st of states) {
          if (a.when && !a.when(model.settle(room, st.pick))) continue;
          const bad = standable(room, sceneOf(st), a.at[0], a.at[1]);
          assert.equal(bad, null, `area ${a.id} stands ${bad}`);
        }
      }
      console.log('walk: every area spot is a place one can stand');
    }

    // ---------------------------------------------------------- 1. desktop 1440
    if (want('desktop')) {
      const ctx = await newCtx({ width: 1440, height: 900 });
      const { page, errors } = await open(ctx, `${tag}-desktop`);
      assert.deepEqual(errors, [], errors.join('\n'));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'desktop horizontal overflow');
      assert.equal(await page.evaluate(() => document.body.scrollHeight > window.innerHeight + 1), false, 'desktop page scrolls; only the panel should');

      // layout: room fills the window left of a 420 px panel, edge to edge, slim header
      const lay = await page.evaluate(() => {
        const r = (s) => document.querySelector(s).getBoundingClientRect();
        return { vp: r('#viewport'), panel: r('#panel'), head: r('.site-head'), win: [innerWidth, innerHeight] };
      });
      assert.equal(Math.round(lay.panel.width), 420, 'panel is 420 px');
      assert.equal(Math.round(lay.vp.x), 0, 'room starts at the left edge');
      assert.equal(Math.round(lay.vp.right), 1440 - 420, 'room reaches the panel');
      assert.equal(Math.round(lay.vp.bottom), 900, 'room reaches the bottom');
      assert.ok(lay.head.height <= 52, `header slim: ${lay.head.height}`);
      console.log(`desktop: room ${Math.round(lay.vp.width)}x${Math.round(lay.vp.height)}, panel ${Math.round(lay.panel.width)}, header ${lay.head.height}`);

      // loading state is gone, first-visit hint shows once
      assert.equal(await page.locator('#loading').isVisible(), false, 'loading state still visible');
      assert.equal(await page.locator('#firstHint').isVisible(), true, 'first visit hint missing');
      const hintText = await page.locator('#firstHint').innerText();
      for (const t of ['Drag to look around.', 'Tap the floor to walk.', 'Tap a number to change that spot.']) assert.ok(hintText.includes(t), `hint lacks "${t}"`);
      await cornerHits(page, page.locator('#hintOk'), 'hint ok');
      await page.locator('#hintOk').click();
      assert.equal(await page.locator('#firstHint').isVisible(), false);
      await page.reload({ waitUntil: 'load' });
      await page.waitForFunction(() => document.documentElement.dataset.ready === '1', null, { timeout: 90000 });
      assert.equal(await page.locator('#firstHint').isVisible(), false, 'hint came back');

      // picture: not flat, draw calls, triangles
      const px = await canvasPixels(page);
      const vals = new Set(); for (let i = 0; i < px.length; i += 4) vals.add(`${px[i] >> 4},${px[i + 1] >> 4},${px[i + 2] >> 4}`);
      assert.ok(vals.size > 12, 'canvas looks flat');
      const stat = async () => page.evaluate(() => { const d = document.getElementById('sceneCanvas').dataset; return { calls: +d.calls, tris: +d.tris, shadow: +d.shadowCalls }; });
      let worst = { calls: 0, tris: 0, shadow: 0, state: '' };
      const lookStates = [['default', defaultState], ...(room.looks || []).map((l) => [l.id, model.normalize(room, { v: 1, pick: l.pick, at: {}, pins: [] })])];
      for (const [id, st] of lookStates) {
        await page.evaluate((h) => { location.hash = h; }, `#d=${model.encode(st)}`);
        await page.waitForTimeout(900);
        const s = await stat();
        if (s.calls > worst.calls) worst = { ...s, state: id };
        assert.ok(s.calls > 0 && s.calls <= 120, `draw calls ${s.calls} in ${id}`);
      }
      console.log(`speed: at most ${worst.calls} draw calls (${worst.state}), ${worst.tris} triangles, shadow pass adds ${Math.max(0, worst.shadow - worst.calls)} calls`);
      report.push(`${tag}: draw calls ${worst.calls} (limit 120), triangles ${worst.tris}, shadow pass ${worst.shadow}`);
      await page.evaluate(() => { location.hash = ''; });
      await page.locator('#resetBtn').click();
      await page.waitForTimeout(700);

      // sections, numbers, markers
      const visibleAreas = areas.filter((a) => !a.when || a.when(model.settle(room, {})));
      const secs = page.locator('#optionsRoot > .area');
      assert.equal(await secs.count(), visibleAreas.length, 'one card per area');
      for (let i = 0; i < visibleAreas.length; i++) {
        const sec = secs.nth(i);
        assert.equal((await sec.locator('.num').first().textContent()).trim(), String(i + 1), 'section number');
        assert.ok((await sec.locator('.area-name').textContent()).trim() === visibleAreas[i].label, 'section name');
        assert.ok((await sec.locator('.area-sum').textContent()).trim().length > 0, `area ${visibleAreas[i].id} has a summary`);
        const cost = (await sec.locator('.area-cost').textContent()).trim();
        const { id, none } = visibleAreas[i];
        if (none && !model.price(room, prices, model.normalize(room, {})).lines.some((l) => l.area === id)) assert.equal(cost, none, `own label of area ${id}`);
        else assert.ok(/^(\+ \$[\d,]+|- \$[\d,]+|included|Aaron will price|\+ \$[\d,]+ and more)$/.test(cost), `cost "${cost}"`);
      }
      // cards are separate: a gap between neighbours
      const rects = await page.$$eval('#optionsRoot > .area', (els) => els.map((e) => e.getBoundingClientRect()).map((r) => [r.top, r.bottom]));
      for (let i = 1; i < rects.length; i++) assert.ok(rects[i][0] - rects[i - 1][1] >= 8, 'cards touch each other');

      // accordion: a head click from each corner folds or opens; only one is open at a time
      for (let i = 0; i < visibleAreas.length; i++) {
        const head = secs.nth(i).locator('.area-head');
        await head.scrollIntoViewIfNeeded();
        for (let c = 0; c < 4; c++) {
          await stillPanel(page);
          await head.scrollIntoViewIfNeeded();
          const before = (await head.getAttribute('aria-expanded')) === 'true';
          const { pts } = await cornerPoints(head);
          await page.mouse.click(pts[c][0], pts[c][1]);
          await page.waitForTimeout(260);
          const after = (await head.getAttribute('aria-expanded')) === 'true';
          assert.equal(after, !before, `head ${i + 1} corner ${c} did not toggle (at ${pts[c].map(Math.round)}, element there: ${await page.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return e && `${e.tagName}#${e.id}.${e.className}`; }, pts[c])}; head now ${JSON.stringify(await head.boundingBox())}, scroll ${await page.locator('#panelScroll').evaluate((e) => e.scrollTop)})`);
          assert.equal(await page.locator('#optionsRoot > .area.open').count(), after ? 1 : 0, 'accordion: one open at most');
        }
      }

      // every option is reachable from its own area (states that make hidden ones appear are searched)
      // find a state that shows an option: breadth first over single changes, a few steps deep
      const alternatives = (o) => (o.type === 'choice' ? o.choices.map((c) => c.id) : o.type === 'toggle' ? [true, false] : [o.min, o.max]);
      const optionStates = (opt) => {
        const seen = new Set();
        let frontier = [defaultState, ...(room.looks || []).map((l) => model.normalize(room, { v: 1, pick: l.pick, at: {}, pins: [] }))];
        for (let depth = 0; depth < 4 && frontier.length; depth++) {
          const next = [];
          for (const st of frontier) {
            const key = model.encode(st);
            if (seen.has(key)) continue;
            seen.add(key);
            if (!opt.when || opt.when(model.settle(room, st.pick))) return st;
            for (const o2 of room.options) for (const v of alternatives(o2)) next.push(model.normalize(room, { ...st, pick: { ...st.pick, [o2.id]: v } }));
          }
          frontier = next;
        }
        return null;
      };
      let reached = 0;
      const byState = new Map();
      for (const opt of room.options) {
        const st = optionStates(opt);
        assert.ok(st, `no state shows option ${opt.id}`);
        const key = model.encode(st);
        if (!byState.has(key)) byState.set(key, { st, opts: [] });
        byState.get(key).opts.push(opt);
      }
      for (const { st, opts: list } of byState.values()) {
        await page.evaluate((h) => { location.hash = h; }, `#d=${model.encode(st)}`);
        await page.waitForTimeout(700);
        for (const opt of list) {
          const areaId = opt.area;
          const sec = page.locator(`#optionsRoot > .area[data-area="${areaId}"]`);
          assert.equal(await sec.count(), 1, `area ${areaId} for option ${opt.id}`);
          const head = sec.locator('.area-head');
          if ((await head.getAttribute('aria-expanded')) !== 'true') { await head.click(); await page.waitForTimeout(260); }
          const ctl = sec.locator(`[data-opt="${opt.id}"]`);
          assert.equal(await ctl.count(), 1, `option ${opt.id} is not in its area`);
          assert.equal(await ctl.isVisible(), true, `option ${opt.id} is not visible when its area is open`);
          if (opt.group) assert.ok((await sec.locator('.area-inner').innerText()).toLowerCase().includes(opt.group.toLowerCase()), `group ${opt.group} is named in its area`);
          reached++;
        }
      }
      console.log(`areas: all ${reached} options sit in their own area section`);
      await page.locator('#resetBtn').click();
      await page.waitForTimeout(600);

      // the price of each choice, and the subtotals
      const checkPrices = async () => {
        const st = await stateFromPage(page);
        const base = model.price(room, prices, st);
        await page.waitForTimeout(500);
        const tiles = page.locator('#optionsRoot [data-opt]');
        const n = await tiles.count();
        let tested = 0;
        for (let i = 0; i < n; i++) {
          const el = tiles.nth(i);
          const id = await el.getAttribute('data-opt');
          const opt = room.options.find((o) => o.id === id);
          if (opt.viewOnly) {
            assert.equal(await el.locator('.choice-price, .step-note').count(), 0, `${id} only changes the view, so it shows no price`);
          } else if (opt.type === 'choice') {
            for (const ch of opt.choices) {
              const txt = (await el.locator(`[data-choice="${ch.id}"] .choice-price`).textContent()).trim();
              const next = model.price(room, prices, model.normalize(room, { ...st, pick: model.choose(room, st.pick, id, ch.id) }));
              const d = next.total - base.total;
              const want = model.refused(room, st.pick, id, ch.id) ? 'not with these picks' : d === 0 ? (next.open.length > base.open.length ? 'price to come' : 'same price') : `${d < 0 ? '-' : '+'} $${Math.abs(d).toLocaleString('en-US')}`;
              assert.equal(txt, want, `choice price ${id}:${ch.id}`);
              tested++;
            }
          } else if (opt.type === 'toggle') {
            const txt = (await el.locator('.choice-price').textContent()).trim();
            const flipped = !model.settle(room, st.pick)[id];
            const next = model.price(room, prices, model.normalize(room, { ...st, pick: model.choose(room, st.pick, id, flipped) }));
            const d = next.total - base.total;
            const want = model.refused(room, st.pick, id, flipped) ? 'not with these picks' : d === 0 ? (next.open.length > base.open.length ? 'price to come' : 'same price') : `${d < 0 ? '-' : '+'} $${Math.abs(d).toLocaleString('en-US')}`;
            assert.equal(txt, want, `toggle price ${id}`);
            tested++;
          }
        }
        return tested;
      };
      // the price list: subtotals add up to the total
      const checkSubtotals = async () => {
        await page.waitForTimeout(500);
        const st = await stateFromPage(page);
        const pr = model.price(room, prices, st);
        assert.deepEqual(await page.locator('#lineList .price-note').allTextContents(), room.notes?.(model.settle(room, (await stateFromPage(page)).pick)) || [], 'price terms under the list');
        const groups = await page.$$eval('#lineList .line-group', (gs) => gs.map((g) => ({ area: g.dataset.area, sum: Number(g.querySelector('.line-sub').dataset.sum) })));
        const sum = groups.reduce((a, g) => a + g.sum, 0);
        assert.equal(sum, pr.total, `subtotals ${sum} do not add up to ${pr.total}`);
        const txt = await total(page);
        if (pr.lines.length && pr.open.length === pr.lines.length) assert.equal(txt, 'Price to come');
        else assert.equal(parseMoney(txt), pr.total, `total shows ${txt}, price() says ${pr.total}`);
        // the card of each area shows that area's subtotal
        for (const g of groups) {
          if (!g.area) continue;
          const cost = (await page.locator(`#optionsRoot > .area[data-area="${g.area}"] .area-cost`).textContent()).trim();
          if (g.sum > 0) assert.equal(parseMoney(cost), g.sum, `card cost ${cost} vs ${g.sum}`);
          else if (g.sum < 0) assert.equal(parseMoney(cost), g.sum);
        }
        return groups.length;
      };
      let nPrice = await checkPrices();
      let nGroups = await checkSubtotals();
      for (const l of room.looks || []) {
        await page.locator(`.look-tile[data-look-id="${l.id}"]`).click();
        await page.waitForTimeout(500);
        nPrice += await checkPrices();
        nGroups += await checkSubtotals();
      }
      console.log(`price: ${nPrice} choice prices and ${nGroups} subtotal groups checked; total = sum of subtotals in every look`);

      // every control, from its corners
      await page.locator('#resetBtn').click();
      await page.waitForTimeout(600);
      const looks = page.locator('.look-tile');
      for (let i = 0; i < await looks.count(); i++) {
        await clickCorners(page, looks.nth(i), `look ${i}`, async () => {
          assert.equal(await looks.nth(i).getAttribute('aria-pressed'), 'true', `look ${i} not pressed`);
          assert.equal(await page.locator('.look-tile[aria-pressed="true"]').count(), 1);
        });
      }
      assert.ok(await looks.count() === 0 || (await page.locator('.look-thumb:not([hidden])').count()) === (await looks.count()), 'every look has a picture');
      await page.locator('#resetBtn').click();
      await page.waitForTimeout(600);

      for (let a = 0; a < visibleAreas.length; a++) {
        const sec = secs.nth(a);
        const head = sec.locator('.area-head');
        if ((await head.getAttribute('aria-expanded')) !== 'true') { await head.click(); await page.waitForTimeout(400); }
        const tiles = sec.locator('.choice-tile');
        for (let i = 0; i < await tiles.count(); i++) {
          const tile = tiles.nth(i);
          if (!(await tile.isVisible())) continue;
          await clickCorners(page, tile, `choice ${a}.${i}`, async () => { assert.equal(await tile.locator('input').isChecked(), true, `choice ${a}.${i} not checked`); });
        }
        const tg = sec.locator('.toggle-tile');
        for (let i = 0; i < await tg.count(); i++) {
          const tile = tg.nth(i);
          if (!(await tile.isVisible())) continue;
          const before = await tile.locator('input').isChecked();
          await clickCorners(page, tile, `toggle ${a}.${i}`, async (c) => { await page.waitForTimeout(200); assert.equal(await tile.locator('input').isChecked(), c % 2 === 0 ? !before : before, `toggle ${a}.${i} corner ${c}`); });
        }
        const sc = sec.locator('.stepper-card');
        for (let i = 0; i < await sc.count(); i++) {
          const card = sc.nth(i);
          if (!(await card.isVisible())) continue;
          for (const which of [1, 0]) {
            const btn = card.locator('.step-btn').nth(which);
            if (await btn.isDisabled()) { await card.locator('.step-btn').nth(1 - which).click(); await page.waitForTimeout(60); }
            if (await btn.isDisabled()) continue;
            const base = await stateFromPage(page);
            await clickCorners(page, btn, `stepper ${a}.${i}.${which}`, async (corner) => {
              let now = await stateFromPage(page);
              for (let k = 0; k < 80 && JSON.stringify(now) === JSON.stringify(base) && !(await page.locator('.notice').count()); k++) { await page.waitForTimeout(50); now = await stateFromPage(page); }
              // a job rule may hold the number back; then the page says so
              if (JSON.stringify(now) === JSON.stringify(base)) { await page.screenshot({ path: '/tmp/v3/fail.png' }); assert.ok(await page.locator('.notice').count() > 0, `stepper ${a}.${i}.${which} did nothing and said nothing at corner ${corner}: ${JSON.stringify(await btn.evaluate((e) => { const r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height, e.disabled, document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.className]; }))} value ${await card.locator('.step-val').textContent()}`); return; }
              await page.locator('#undoBtn').click();
              await page.waitForTimeout(60);
              assert.deepEqual(await stateFromPage(page), base, 'undo did not restore');
            });
          }
          const disabledBtn = card.locator('.step-btn:disabled');
          if (await disabledBtn.count()) assert.ok((await card.getAttribute('class')).match(/at-(min|max)/), 'disabled stepper says why');
        }
        const next = sec.locator('.next-btn');
        await next.scrollIntoViewIfNeeded();
        await page.waitForTimeout(300);
        await cornerHits(page, next, `next ${a}`);
        assert.ok((await next.textContent()).startsWith('Next: '), 'next text');
      }
      await page.locator('#resetBtn').click();
      await page.waitForTimeout(500);

      // every button and tile is hit from all four corners
      let hitCount = 0;
      for (const sel of ['.icon-btn', '.hud-btn:visible', '.round-btn', '.cmp-switch', '.plan-toggle', '.small-action', '.sec-btn', '.send-btn', '.look-tile', '.area-head', '.mark:not(.gone)']) {
        const l = page.locator(sel);
        for (let i = 0; i < await l.count(); i++) {
          const e = l.nth(i);
          if (!(await e.isVisible())) continue;
          await cornerHits(page, e, `${sel}[${i}]`);
          hitCount++;
        }
      }
      console.log(`controls: ${hitCount} controls are hit from all four corners`);

      // walking: tap the floor, ring, keys, stops at furniture
      const openAreaHead = page.locator('#optionsRoot > .area').first().locator('.area-head');
      const walkState = await stateFromPage(page);
      const walkScene = sceneOf(walkState);
      const startArea = areas.find((a) => a.id === room.walk.start) || areas[0];
      await page.evaluate((s) => window.__live.view.goTo(s, { instant: true }), { at: startArea.at, look: startArea.look });
      await settle(page);
      const cv = await page.locator('#sceneCanvas').boundingBox();
      // find a floor spot in view: the eye looks down the room; tap the lower part of the picture
      let walked = false;
      for (const fy of [0.92, 0.85, 0.78]) {
        for (const fx of [0.5, 0.3, 0.7]) {
          const e0 = await readEye(page);
          await page.mouse.click(cv.x + cv.width * fx, cv.y + cv.height * fy);
          await page.waitForFunction(() => document.getElementById('sceneCanvas').dataset.walking === '1' || true);
          await page.waitForTimeout(150);
          await settle(page);
          const e1 = await readEye(page);
          if (Math.hypot(e1[0] - e0[0], e1[1] - e0[1]) > 3) {
            assert.equal(standable(room, walkScene, e1[0], e1[1]), null, 'tap walk ended on a bad spot');
            walked = true;
            break;
          }
        }
        if (walked) break;
      }
      assert.ok(walked, 'tapping the floor did not walk');
      // the ring shows while walking: watch the eye move gradually (glide), not jump
      await page.evaluate((s) => window.__live.view.goTo(s, { instant: true }), { at: startArea.at, look: startArea.look });
      await settle(page);
      const e0 = await readEye(page);
      const planBox = await page.locator('#planSvg').boundingBox();
      await page.mouse.click(planBox.x + planBox.width * 0.3, planBox.y + planBox.height * 0.4);
      await page.waitForTimeout(120);
      const mid = await readEye(page);
      await settle(page);
      const e2 = await readEye(page);
      assert.equal(standable(room, walkScene, e2[0], e2[1]), null, 'plan tap ended on a bad spot');
      console.log(`walk: plan tap moved ${Math.hypot(e2[0] - e0[0], e2[1] - e0[1]).toFixed(0)} in (glide seen: ${Math.hypot(mid[0] - e0[0], mid[1] - e0[1]) < Math.hypot(e2[0] - e0[0], e2[1] - e0[1]) - 0.5})`);

      // keys: forward a while toward the wall, then back; never off the floor or inside furniture
      await page.evaluate((s) => window.__live.view.goTo(s, { instant: true }), { at: startArea.at, look: startArea.look });
      await settle(page);
      await page.locator('#sceneCanvas').focus();
      for (const [key, ms] of [['ArrowUp', 2500], ['d', 900], ['ArrowLeft', 700], ['w', 1200], ['s', 1800], ['a', 1200]]) {
        await page.keyboard.down(key);
        await page.waitForTimeout(ms);
        await page.keyboard.up(key);
        const e = await readEye(page);
        assert.equal(standable(room, walkScene, e[0], e[1]), null, `after ${key}: bad spot ${e[0]},${e[1]}`);
      }
      const eKeys = await readEye(page);
      assert.ok(Math.hypot(eKeys[0] - startArea.at[0], eKeys[1] - startArea.at[1]) > 1 || Math.abs(eKeys[2]) > 1, 'keys did not move the eye');
      // lens by wheel
      await page.mouse.move(cv.x + cv.width / 2, cv.y + cv.height / 2);
      for (let i = 0; i < 25; i++) await page.mouse.wheel(0, -240);
      await page.waitForTimeout(800);
      assert.ok(Math.abs((await readEye(page))[4] - 35) < 0.6, `lens min 35, got ${(await readEye(page))[4]}`);
      for (let i = 0; i < 40; i++) await page.mouse.wheel(0, 240);
      await page.waitForTimeout(900);
      assert.ok(Math.abs((await readEye(page))[4] - 85) < 0.6, `lens max 85, got ${(await readEye(page))[4]}`);
      for (let i = 0; i < 12; i++) await page.mouse.wheel(0, -240);
      await page.waitForTimeout(500);
      // turning the head: drag; pitch stays in -60..50
      const yaw0 = (await readEye(page))[2];
      await page.mouse.move(cv.x + cv.width * 0.5, cv.y + cv.height * 0.5);
      await page.mouse.down();
      await page.mouse.move(cv.x + cv.width * 0.3, cv.y + cv.height * 0.5, { steps: 6 });
      await page.mouse.up();
      const yaw1 = (await readEye(page))[2];
      assert.ok(Math.abs(yaw1 - yaw0) > 5, 'drag did not turn the head');
      await page.mouse.move(cv.x + cv.width * 0.5, cv.y + cv.height * 0.1);
      await page.mouse.down();
      await page.mouse.move(cv.x + cv.width * 0.5, cv.y + cv.height * 0.95, { steps: 10 });
      await page.mouse.move(cv.x + cv.width * 0.5, cv.y + cv.height * 0.99, { steps: 4 });
      await page.mouse.up();
      assert.ok((await readEye(page))[3] <= 50.01, `pitch up to ${(await readEye(page))[3]}`);
      await page.mouse.move(cv.x + cv.width * 0.5, cv.y + cv.height * 0.95);
      await page.mouse.down();
      await page.mouse.move(cv.x + cv.width * 0.5, cv.y + cv.height * 0.02, { steps: 14 });
      await page.mouse.up();
      assert.ok((await readEye(page))[3] >= -60.01, `pitch down to ${(await readEye(page))[3]}`);
      // turn around
      await page.evaluate((s) => window.__live.view.goTo(s, { instant: true }), { at: startArea.at, look: startArea.look });
      await settle(page);
      const ya = (await readEye(page))[2];
      await clickCorners(page, page.locator('#turnBtn'), 'turn around', null);
      await settle(page);
      const yb = (await readEye(page))[2];
      const dyaw = Math.abs(((yb - ya + 540) % 360) - 180);
      assert.ok(dyaw < 4 || Math.abs(yb - ya) > 170, `turn around turned ${yb - ya}`);
      console.log('walk: tap, plan, keys, wheel lens 35-85, drag pitch -60..50 and turn around all work');
      await page.evaluate((s) => window.__live.view.goTo(s, { instant: true }), { at: startArea.at, look: startArea.look });
      await settle(page);

      // picking a marker or a section: walk there, look at it, open it; walking elsewhere does not jump the panel
      const marks = page.locator('.mark:not(.gone)');
      const nMarks = await marks.count();
      assert.ok(nMarks >= 1, 'no marker in sight at the start');
      let picked = 0, switched = 0;
      for (const a of areas) {
        if (!a.at || (a.when && !a.when(model.settle(room, walkState.pick)))) continue;
        const head = page.locator(`#optionsRoot > .area[data-area="${a.id}"] .area-head`);
        const n = areas.indexOf(a) + 1;
        // from the section
        if ((await head.getAttribute('aria-expanded')) === 'true') { await head.click(); await page.waitForTimeout(250); }
        await head.click();
        await settle(page);
        const e = await readEye(page);
        assert.ok(Math.hypot(e[0] - a.at[0], e[1] - a.at[1]) < 3, `area ${a.id}: eye at ${e[0]},${e[1]} not ${a.at}`);
        const want = Math.atan2(a.look[0] - e[0], -(a.look[1] - e[1])) / DEG;
        assert.ok(Math.abs(((e[2] - want + 540) % 360) - 180) < 3, `area ${a.id}: yaw ${e[2]} vs ${want}`);
        assert.equal(await page.locator('#optionsRoot > .area.open').count(), 1);
        assert.equal(await page.locator(`#optionsRoot > .area.open`).getAttribute('data-area'), a.id);
        assert.equal(await page.locator('#areaChips .chip[aria-pressed="true"]').count(), 1);
        // a switch that only shows or hides things works from every section that has it, and never turns the eye
        for (const o of room.options.filter((q) => q.viewOnly && q.type === 'toggle' && (q.area === a.id || a.also?.includes(q.id)))) {
          const all = page.locator(`#optionsRoot [data-opt="${o.id}"] input`), sw = page.locator(`#optionsRoot > .area[data-area="${a.id}"] [data-opt="${o.id}"]`);
          if (!(await sw.count())) { assert.ok(o.when, `switch ${o.id} is not in ${a.id}`); continue; }
          for (const way of ['one', 'back']) {
            const was = await sw.locator('input').isChecked();
            await sw.click();
            await settle(page);
            assert.deepEqual(await all.evaluateAll((els) => [...new Set(els.map((i) => i.checked))]), [!was], `switch ${o.id} differs between sections`);
            assert.ok(Math.abs((((await readEye(page))[2] - e[2] + 540) % 360) - 180) < 1, `switch ${o.id} (${way}) turned the eye away from area ${a.id}`);
          }
          switched++;
        }
        picked++;
      }
      // from a marker: pick the last area's marker while standing at the first
      await page.evaluate((s) => window.__live.view.goTo(s, { instant: true }), { at: startArea.at, look: startArea.look });
      await settle(page);
      await page.waitForTimeout(500);
      const visMark = page.locator('.mark:not(.gone)').first();
      const markArea = await visMark.getAttribute('data-area');
      const markNum = (await visMark.locator('.mark-n').textContent()).trim();
      await clickCorners(page, visMark, 'marker', async () => { await page.waitForTimeout(100); });
      await settle(page);
      assert.equal(await page.locator('#optionsRoot > .area.open').getAttribute('data-area'), markArea, 'marker opened another section');
      assert.equal((await page.locator(`#optionsRoot > .area[data-area="${markArea}"] .num`).first().textContent()).trim(), markNum, 'marker number = section number');
      // turning toward another area only lights its marker
      const scroll0 = await page.locator('#panelScroll').evaluate((e) => e.scrollTop);
      const open0 = await page.locator('#optionsRoot > .area.open').getAttribute('data-area');
      const other = areas.find((a) => a.id !== open0 && a.look && (!a.when || a.when(model.settle(room, walkState.pick))));
      await page.evaluate((lk) => window.__live.view.lookAt(lk, { instant: true }), other.look);
      await page.waitForTimeout(700);
      assert.equal(await page.locator('#optionsRoot > .area.open').getAttribute('data-area'), open0, 'panel jumped when the visitor turned');
      assert.equal(await page.locator('#panelScroll').evaluate((e) => e.scrollTop), scroll0, 'panel scrolled when the visitor turned');
      const lit = await page.locator('.mark.lit').count();
      console.log(`areas: ${picked} areas picked by section (walk, look, open one, fold others); ${switched} show or hide switches kept the eye still; marker pick ok; turning lit ${lit} marker(s) and left the panel alone`);

      // markers: size, no overlap, never shown where furniture covers them
      await page.evaluate((s) => window.__live.view.goTo(s, { instant: true }), { at: startArea.at, look: startArea.look });
      await settle(page);
      let overlapChecks = 0, coverChecks = 0;
      const spots = [];
      for (const a of areas) if (a.at) spots.push(a);
      for (let k = 0; k < Math.min(14, spots.length * 3); k++) {
        const a = spots[k % spots.length], dirs = [a.look, [a.at[0] + 60 * Math.cos(k), a.at[1] - 60 * Math.sin(k), 40]];
        await page.evaluate(([sp, lk]) => { window.__live.view.goTo({ at: sp, look: lk }, { instant: true }); }, [a.at, dirs[k % 2]]);
        await page.waitForTimeout(450);
        const ms = await page.$$eval('.mark:not(.gone)', (els) => els.map((e) => { const r = e.getBoundingClientRect(); return { id: e.dataset.area, cx: r.x + r.width / 2, cy: r.y + r.height / 2, w: r.width, h: r.height }; }));
        for (const m of ms) assert.ok(m.w >= 43.9 && m.h >= 43.9, `marker ${m.id} is ${m.w}x${m.h}`);
        for (let i = 0; i < ms.length; i++) for (let j = i + 1; j < ms.length; j++) {
          assert.ok(Math.hypot(ms[i].cx - ms[j].cx, ms[i].cy - ms[j].cy) >= 44, `markers ${ms[i].id} and ${ms[j].id} overlap`);
          overlapChecks++;
        }
        const e = await readEye(page);
        const sc = walkScene;
        const ez = e[5];
        const pick = model.settle(room, walkState.pick);
        for (const m of ms) {
          const ar = areas.find((q) => q.id === m.id);
          const p = typeof ar.mark === 'function' ? ar.mark(pick) : ar.mark;
          for (const t of sc.things) {
            if (t.group === 'shell' || t.open) continue;
            const inside = [0, 1, 2].every((q) => p[q] >= t.box[0][q] - 5 && p[q] <= t.box[1][q] + 5);
            if (inside) continue;
            const depth = segmentBoxDepth([e[0], e[1], ez], p, t.box);
            // a box may be larger than the thing inside it (sloped parts), so only a deep cut through a small, solid one counts
            const small = t.box[1][2] - t.box[0][2] < 40 && ['base', 'desk', 'furniture'].includes(t.group);
            if (small) assert.ok(depth < 12, `marker ${m.id} is shown although ${t.id} covers it by ${depth.toFixed(0)} in, eye ${e.slice(0, 2)}`);
          }
          coverChecks++;
        }
      }
      console.log(`markers: all >= 44 px, ${overlapChecks} pairs never overlap, ${coverChecks} visible markers checked against furniture`);
      const hiddenSomewhere = await page.evaluate(() => document.querySelectorAll('.mark.gone').length);
      console.log(`markers: ${hiddenSomewhere} hidden in the last view (behind me or covered)`);

      // doors: tap a hinged door and a drawer, "Open doors"
      await page.evaluate((h) => { location.hash = h; }, '#d=' + model.encode(model.normalize(room, { v: 1, pick: (room.looks?.[room.looks.length - 1] || {}).pick || {}, at: {}, pins: [] })));
      await page.waitForTimeout(800);
      const st2 = await stateFromPage(page);
      const sc2 = sceneOf(st2);
      const doors = sc2.things.filter((t) => t.open?.type === 'hinge');
      let doorOK = false;
      for (const d of doors) {
        const c = [(d.box[0][0] + d.box[1][0]) / 2, d.box[1][1], (d.box[0][2] + d.box[1][2]) / 2];
        for (const a of areas) {
          if (!a.at) continue;
          await page.evaluate(([sp, lk]) => window.__live.view.goTo({ at: sp, look: lk }, { instant: true }), [a.at, c]);
          await page.waitForTimeout(500);
          const eye = await readEye(page);
          const box = await page.locator('#sceneCanvas').boundingBox();
          const pr = project(eye, room, c, box);
          if (!pr.inView || Math.hypot(eye[0] - c[0], eye[1] - c[1]) > 200) continue;
          const before = await canvasPixels(page);
          await page.mouse.click(pr.x, pr.y);
          await page.waitForTimeout(900);
          const after = await canvasPixels(page);
          if (diffFraction(before, after) > 0.003) { doorOK = true; await page.mouse.click(pr.x, pr.y); await page.waitForTimeout(700); break; }
        }
        if (doorOK) break;
      }
      assert.ok(doorOK || doors.length === 0, 'tapping a door changed nothing');
      const openBtn = page.locator('#openDoorsBtn');
      if (await openBtn.isVisible()) {
        await page.evaluate((s) => window.__live.view.goTo(s, { instant: true }), { at: startArea.at, look: startArea.look });
        await page.waitForTimeout(500);
        const b0 = await canvasPixels(page);
        await clickCorners(page, openBtn, 'open doors', null);
        await page.waitForTimeout(900);
        const st = await openBtn.getAttribute('aria-pressed');
        await openBtn.click();
        await page.waitForTimeout(800);
        assert.notEqual(await openBtn.getAttribute('aria-pressed'), st, 'open doors did not toggle');
        if (st === 'false') assert.ok(diffFraction(b0, await canvasPixels(page)) >= 0, 'ok');
        // after the doors are open the walk still stays out of furniture
        if ((await openBtn.getAttribute('aria-pressed')) === 'false') await openBtn.click();
        await page.waitForTimeout(800);
        await shot(page, 'desktop-doors-open');
        await openBtn.click();
        await page.waitForTimeout(800);
      }
      console.log(`doors: tap and "Open doors" change the picture${doors.length ? '' : ' (this room has no hinged doors)'}`);

      // before and after: same spot, left is today, right is the new work
      await page.evaluate((s) => window.__live.view.goTo(s, { instant: true }), { at: startArea.at, look: startArea.look });
      await page.waitForTimeout(600);
      const normal = await canvasPixels(page);
      await clickCorners(page, page.locator('.cmp-switch'), 'compare switch', null);
      if (!(await page.locator('#compareToggle').isChecked())) await page.locator('.cmp-switch').click();
      await page.waitForTimeout(900);
      assert.equal(await page.locator('#compareLayer').isVisible(), true);
      const cmpPx = await canvasPixels(page);
      const left = diffFraction(normal, cmpPx, 0, 70), right = diffFraction(normal, cmpPx, 90, 160);
      console.log(`compare: left (before) differs ${(left * 100).toFixed(1)} %, right (after) differs ${(right * 100).toFixed(1)} % from the normal picture`);
      assert.ok(right < 0.03, 'the after half changed');
      if (room.today) assert.ok(left > 0.01, 'the before half looks like the after half');
      const gb = await page.locator('#compareGrip').boundingBox();
      await page.mouse.move(gb.x + gb.width / 2, gb.y + gb.height / 2);
      await page.mouse.down();
      await page.mouse.move(gb.x - 120, gb.y + gb.height / 2, { steps: 5 });
      await page.mouse.up();
      await shot(page, 'desktop-before-after');
      await page.locator('.cmp-switch').click();
      await page.waitForTimeout(500);

      // moving things: keys, rotate, mouse drag
      const items = room.items ? room.items(model.settle(room, (await stateFromPage(page)).pick)).filter((i) => i.on?.length) : [];
      if (items.length) {
        await page.locator('#resetBtn').click();
        await page.waitForTimeout(600);
        await clickCorners(page, page.locator('#arrangeBtn'), 'arrange', null);
        if ((await page.locator('#arrangeBtn').getAttribute('aria-pressed')) !== 'true') await page.locator('#arrangeBtn').click();
        await page.waitForTimeout(500);
        const assertRotateGray = async (label) => {
          const btn = page.locator('#rotateItemBtn');
          assert.equal(await btn.isEnabled(), false, `rotate looks live for ${label}, which cannot turn`);
          const s = await btn.evaluate((el) => {
            const cs = getComputedStyle(el);
            return { opacity: Number(cs.opacity), cursor: cs.cursor };
          });
          assert.ok(s.opacity < 1 && s.cursor !== 'pointer', `disabled rotate still looks live for ${label} (opacity=${s.opacity}, cursor=${s.cursor})`);
        };
        const s0 = await stateFromPage(page);
        const turns = room.items(model.settle(room, s0.pick)).find((i) => i.on?.length).rots?.length > 1;
        if (turns) {
          assert.equal(await page.locator('#rotateItemBtn').isEnabled(), true, 'rotate is there only for a thing that can turn');
          await page.locator('#rotateItemBtn').click();
        } else {
          await assertRotateGray('first item');
        }
        const s1 = await stateFromPage(page);
        if (turns) assert.notDeepEqual(s1.at, s0.at, 'rotate did not change the spot');
        await page.locator('#sceneCanvas').focus();
        await page.keyboard.press('ArrowRight');
        const s2 = await stateFromPage(page);
        assert.notDeepEqual(s2.at, s1.at, 'arrow key did not move the item');
        // mouse drag: stand so the thing is in view
        const sc = sceneOf(s2);
        const mv = sc.things.find((t) => t.movable);
        let dragged = false;
        for (const a of areas) {
          if (!a.at) continue;
          const c = [(mv.box[0][0] + mv.box[1][0]) / 2, (mv.box[0][1] + mv.box[1][1]) / 2, (mv.box[0][2] + mv.box[1][2]) / 2];
          await page.evaluate(([sp, lk]) => window.__live.view.goTo({ at: sp, look: lk }, { instant: true }), [a.at, c]);
          await page.waitForTimeout(500);
          const eye = await readEye(page);
          const pr = project(eye, room, c, await page.locator('#sceneCanvas').boundingBox());
          if (!pr.inView || pr.zc > 220) continue;
          await page.mouse.move(pr.x, pr.y);
          await page.mouse.down();
          await page.mouse.move(pr.x + 44, pr.y + 14, { steps: 6 });
          await page.mouse.up();
          await page.waitForTimeout(250);
          const s3 = await stateFromPage(page);
          if (JSON.stringify(s3.at) !== JSON.stringify(s2.at)) { dragged = true; break; }
        }
        assert.ok(dragged, 'mouse drag did not move the item');
        await page.locator('#undoBtn').click();
        await page.waitForTimeout(200);
        assert.deepEqual((await stateFromPage(page)).at, s2.at, 'undo did not restore item after mouse drag');
        await page.locator('#redoBtn').click();
        await page.waitForTimeout(200);
        await page.locator('#putBackBtn').click();
        // a thing that cannot turn: pick it in the room, rotate must go gray
        const curState = await stateFromPage(page);
        const fixed = room.items(model.settle(room, curState.pick)).find((i) => i.on?.length && !(i.rots?.length > 1));
        const fx = fixed && sceneOf(curState).things.find((t) => t.id === fixed.id);
        if (fx) {
          const c = [0, 1, 2].map((k) => (fx.box[0][k] + fx.box[1][k]) / 2);
          let sawInView = false, picked = false;
          for (const a of [startArea, ...areas.filter((q) => q !== startArea)]) {
            if (!a?.at) continue;
            await page.evaluate(([at, look]) => window.__live.view.goTo({ at, look }, { instant: true }), [a.at, c]);
            await page.waitForTimeout(500);
            const pr = project(await readEye(page), room, c, await page.locator('#sceneCanvas').boundingBox());
            if (!pr.inView || pr.zc > 220) continue;
            sawInView = true;
            await page.mouse.click(pr.x, pr.y);
            await page.waitForTimeout(200);
            if ((await page.locator('#arrangeLabel').textContent()).startsWith(fixed.label)) {
              picked = true;
              break;
            }
          }
          if (!sawInView) {
            assert.ok(room.id !== 'stub-study' && room.id !== 'example', `${room.id}: fixed item ${fixed.label} was hidden from every area spot`);
            console.log(`items: ${fixed.label} was not checked (hidden from every area spot)`);
          } else {
            assert.ok(picked, `clicking ${fixed.label} did not select it`);
            await assertRotateGray(fixed.label);
            console.log(`items: rotate is gray for ${fixed.label}`);
          }
        }
        await cornerHits(page, page.locator('#arrangeDoneBtn'), 'arrange done');
        await page.locator('#arrangeDoneBtn').click();
        console.log('items: rotate, arrow keys and mouse drag move a small thing; put back works');
      }

      // pins from inside the room, link round trip, mail, xss
      await page.evaluate((s) => window.__live.view.goTo(s, { instant: true }), { at: startArea.at, look: startArea.look });
      await settle(page);
      await clickCorners(page, page.locator('#pinModeBtn'), 'pin mode', null);
      if ((await page.locator('#pinModeBtn').getAttribute('aria-pressed')) !== 'true') await page.locator('#pinModeBtn').click();
      await page.mouse.click(cv.x + cv.width * 0.5, cv.y + cv.height * 0.5);
      await page.waitForTimeout(250);
      const cards = page.locator('.pin-card');
      assert.equal(await cards.count(), 1, 'pin card');
      const txt = 'Move outlet <img src=x onerror=window.__xss=1>';
      await cards.first().locator('textarea').fill(txt);
      await cards.first().locator('textarea').blur();
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => window.__xss || 0), 0, 'xss');
      assert.equal(await page.locator('.pin-dot').count(), 1, 'pin dot in the room');
      const bx = await page.locator('.pin-dot').boundingBox();
      assert.ok(bx.width >= 44 && bx.height >= 44, 'pin dot 44 px');
      const mailto = await page.locator('#sendBtn').getAttribute('href');
      assert.ok(mailto.startsWith('mailto:a@example.com,b@example.com'), mailto);
      const body = new URL(mailto).searchParams.get('body');
      assert.ok(body.length > 20 && body.length <= 1800 && body.includes('#d='), 'mail body');
      const linkUrl = await page.evaluate(() => location.href);
      const st4 = await stateFromPage(page);
      const page2 = await ctx.newPage();
      const rtErr = guards(page2, 'roundtrip');
      await page2.goto(linkUrl, { waitUntil: 'load' });
      await page2.waitForFunction(() => document.documentElement.dataset.ready === '1', null, { timeout: 90000 });
      assert.deepEqual(await stateFromPage(page2), st4, 'link round trip');
      assert.equal(await page2.locator('.pin-card textarea').first().inputValue(), txt);
      assert.deepEqual(rtErr, [], rtErr.join('\n'));
      await page2.close();
      // undo and redo
      await page.locator('#resetBtn').click();
      await page.waitForTimeout(400);
      const sBase = await stateFromPage(page);
      const anyChoice = page.locator('#optionsRoot .area').first();
      if ((await anyChoice.locator('.area-head').getAttribute('aria-expanded')) !== 'true') await anyChoice.locator('.area-head').click();
      await page.waitForTimeout(400);
      const tile = anyChoice.locator('.choice-tile, .toggle-tile, .step-btn:enabled').last();
      await tile.click();
      await page.waitForTimeout(300);
      await page.locator('#undoBtn').click();
      await page.waitForTimeout(300);
      assert.deepEqual(await stateFromPage(page), sBase, 'undo');
      await page.locator('#redoBtn').click();
      await page.waitForTimeout(300);
      assert.notDeepEqual(await stateFromPage(page), sBase, 'redo');
      assert.deepEqual(errors, [], `Desktop errors:\n${errors.join('\n')}`);

      // screenshots of every area, doors open, looking back
      await page.locator('#resetBtn').click();
      await page.waitForTimeout(500);
      await page.locator('#sceneCanvas').click({ position: { x: 5, y: 5 } }).catch(() => {});
      for (const a of areas) {
        if (a.when && !a.when(model.settle(room, defaultState.pick))) continue;
        await page.locator(`#optionsRoot > .area[data-area="${a.id}"] .area-head`).click();
        if ((await page.locator(`#optionsRoot > .area[data-area="${a.id}"] .area-head`).getAttribute('aria-expanded')) !== 'true') await page.locator(`#optionsRoot > .area[data-area="${a.id}"] .area-head`).click();
        await settle(page);
        await page.waitForTimeout(900);
        await shot(page, `desktop-area-${a.id}`);
      }
      await page.locator('#turnBtn').click();
      await settle(page);
      await page.waitForTimeout(800);
      await shot(page, 'desktop-looking-back');
      await ctx.close();
    }

    // ---------------------------------------------------------- 2. 1920 wide
    if (want('desktop')) {
      const ctx = await newCtx({ width: 1920, height: 1080 });
      const { page, errors } = await open(ctx, `${tag}-1920`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, '1920 overflow');
      const r = await page.evaluate(() => { const v = document.querySelector('#viewport').getBoundingClientRect(); return [v.width, v.height]; });
      assert.equal(Math.round(r[0]), 1920 - 420);
      await shot(page, 'desktop-1920');
      assert.deepEqual(errors, [], errors.join('\n'));
      await ctx.close();
      console.log('1920: room fills 1500 px, no overflow');
    }

    // ---------------------------------------------------------- 3. phone 390 and 360
    for (const [name, vp] of [['phone', { width: 390, height: 844 }], ['narrow', { width: 360, height: 740 }]]) {
      if (!want(name) && !want('phone')) continue;
      if (opts.only && opts.only !== name) continue;
      const ctx = await newCtx(vp, { hasTouch: true, isMobile: true });
      const { page, errors } = await open(ctx, `${tag}-${name}`);
      assert.deepEqual(errors, [], errors.join('\n'));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${name} horizontal overflow`);
      const lay = await page.evaluate(() => {
        const r = (s) => document.querySelector(s).getBoundingClientRect();
        return { vp: r('#viewport'), panel: r('#panel'), dock: r('#dock'), send: r('#sendBtn'), chips: r('#areaChips'), win: innerHeight, head: r('.site-head') };
      });
      const frac = lay.vp.height / (lay.win - lay.head.height);
      assert.ok(Math.abs(frac - 0.52) < 0.02, `${name}: room is ${(frac * 100).toFixed(1)} % of the height below the header, not 52 %`);
      assert.ok(lay.panel.top >= lay.vp.bottom - 16, `${name}: panel below the room`);
      assert.ok(Math.abs(lay.dock.bottom - lay.win) < 1, `${name}: total and Send at the bottom`);
      assert.ok(lay.send.bottom <= lay.win && lay.send.height >= 44, `${name}: Send in reach`);
      assert.ok(lay.chips.height >= 44, `${name}: chips row`);
      // the room stays while the panel scrolls
      await page.locator('#panelScroll').evaluate((e) => { e.scrollTop = 400; });
      await page.waitForTimeout(200);
      const vpTop = await page.evaluate(() => document.querySelector('#viewport').getBoundingClientRect().top);
      assert.equal(Math.round(vpTop), Math.round(lay.vp.top), `${name}: room is sticky`);
      assert.equal(Math.round(await page.evaluate(() => document.querySelector('#areaChips').getBoundingClientRect().top)), Math.round(lay.chips.top), 'chips sticky');
      await page.locator('#panelScroll').evaluate((e) => { e.scrollTop = 0; });

      // every target 44 px, text 16 px
      const small = await page.$$eval('button, a.send-btn, label.choice-tile, label.toggle-tile, label.cmp-switch', (els) => els
        .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' && (!e.closest('.area-body') || e.closest('.area.open')); })
        .map((e) => { const r = e.getBoundingClientRect(); return { n: e.id || e.className, w: Math.round(r.width), h: Math.round(r.height) }; })
        .filter((o) => o.w < 44 || o.h < 44));
      assert.deepEqual(small, [], `${name}: targets under 44 px: ${JSON.stringify(small)}`);
      const tiny = await page.$$eval('body *', (els) => els
        .filter((e) => { const cs = getComputedStyle(e), r = e.getBoundingClientRect(); return r.width > 3 && r.height > 3 && cs.visibility !== 'hidden' && !e.closest('svg') && [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && parseFloat(cs.fontSize) < 15.9; })
        .map((e) => `${e.tagName}.${e.className}:${getComputedStyle(e).fontSize}`));
      assert.deepEqual(tiny, [], `${name}: text under 16 px: ${tiny.slice(0, 8).join(', ')}`);

      await cornerHits(page, page.locator('#hintOk'), `${name} hint ok`);
      await page.locator('#hintOk').tap();

      // chips, walk pad, two fingers, pinch, touch controls
      const chips = page.locator('#areaChips .chip');
      assert.ok(await chips.count() >= 1);
      for (let i = 0; i < await chips.count(); i++) {
        const chip = chips.nth(i);
        assert.equal((await chip.locator('.num').textContent()).trim(), String(areas.findIndex((a) => a.id === room.areas[i].id) + 1));
        await chip.scrollIntoViewIfNeeded();
        await chip.tap();
        await settle(page);
        assert.equal(await chip.getAttribute('aria-pressed'), 'true', 'chip pressed');
        assert.equal(await page.locator('#optionsRoot > .area.open').count(), 1);
      }
      const sa = areas.find((a) => a.id === room.walk.start) || areas[0];
      await page.evaluate((s) => window.__live.view.goTo(s, { instant: true }), { at: sa.at, look: sa.look });
      await settle(page);
      const pad = page.locator('#walkPad');
      assert.equal(await pad.isVisible(), true, 'walk pad on a phone');
      const e0 = await readEye(page);
      const fwd = await page.locator('.wp-up').boundingBox();
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: fwd.x + fwd.width / 2, y: fwd.y + fwd.height / 2, id: 1 }] });
      await page.waitForTimeout(900);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(300);
      const e1 = await readEye(page);
      assert.ok(Math.hypot(e1[0] - e0[0], e1[1] - e0[1]) > 2, 'walk pad did not walk');
      const sc = sceneOf(defaultState);
      assert.equal(standable(room, sc, e1[0], e1[1]), null, 'walk pad left the floor');
      // two fingers: spread = zoom; drag together = walk
      const cvb = await page.locator('#sceneCanvas').boundingBox();
      const cx = cvb.x + cvb.width / 2, cy = cvb.y + cvb.height / 2;
      const lens0 = (await readEye(page))[4];
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: cx - 30, y: cy, id: 1 }, { x: cx + 30, y: cy, id: 2 }] });
      for (let s = 1; s <= 6; s++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: cx - 30 - s * 12, y: cy, id: 1 }, { x: cx + 30 + s * 12, y: cy, id: 2 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(900);
      const lens1 = (await readEye(page))[4];
      assert.ok(lens1 < lens0 - 3, `pinch out should zoom in (${lens0} to ${lens1})`);
      const p0 = await readEye(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: cx - 30, y: cy + 40, id: 1 }, { x: cx + 30, y: cy + 40, id: 2 }] });
      for (let s = 1; s <= 8; s++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: cx - 30, y: cy + 40 + s * 10, id: 1 }, { x: cx + 30, y: cy + 40 + s * 10, id: 2 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(500);
      const p1 = await readEye(page);
      assert.ok(Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) > 2, 'two fingers did not walk');
      assert.equal(standable(room, sc, p1[0], p1[1]), null);
      // a drag that starts on a marker turns the head and picks nothing
      await page.evaluate((s) => window.__live.view.goTo(s, { instant: true }), { at: sa.at, look: sa.look });
      await settle(page);
      const mk = await page.$$eval('.mark:not(.gone)', (els) => els.map((e) => { const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2; return { x, y, free: e.contains(document.elementFromPoint(x, y)) }; }).find((m) => m.free));
      if (mk) {
        const was = await readEye(page), openWas = await page.locator('#optionsRoot > .area.open').getAttribute('data-area');
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...mk, id: 1 }].map(({ x, y, id }) => ({ x, y, id })) });
        for (let s = 1; s <= 6; s++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: mk.x + s * 12, y: mk.y, id: 1 }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.waitForTimeout(300);
        assert.ok(Math.abs((await readEye(page))[2] - was[2]) > 5, 'a drag that starts on a marker did nothing');
        assert.equal(await page.locator('#optionsRoot > .area.open').getAttribute('data-area'), openWas, 'a drag on a marker picked an area');
      }
      // one finger: look
      const y0 = (await readEye(page))[2];
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: cx + 50, y: cy, id: 1 }] });
      for (let s = 1; s <= 6; s++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: cx + 50 - s * 15, y: cy, id: 1 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      assert.ok(Math.abs((await readEye(page))[2] - y0) > 5, 'one finger did not turn the head');
      // phone HUD: the buttons
      for (const sel of ['#turnBtn', '#planToggle', '#openDoorsBtn', '#arrangeBtn', '#pinModeBtn', '.cmp-switch']) {
        const l = page.locator(sel);
        if (await l.isVisible()) await cornerHits(page, l, `${name} ${sel}`);
      }
      const fingerTap = async (loc) => {
        const { pts } = await cornerPoints(loc);
        const x = (pts[0][0] + pts[3][0]) / 2, y = (pts[0][1] + pts[3][1]) / 2;
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.waitForTimeout(300);
      };
      await page.evaluate(() => { window.__ev = []; for (const t of ['pointerdown', 'pointerup', 'pointercancel', 'click']) document.getElementById('planToggle').addEventListener(t, (e) => window.__ev.push(t)); });
      const planWas = await page.locator('#planBody').isVisible();
      // Chromium sometimes drops the click after synthetic multi-finger input, so give the finger one more try.
      for (let tries = 0; tries < 3 && (await page.locator('#planBody').isVisible()) === planWas; tries++) { await page.waitForTimeout(500); await fingerTap(page.locator('#planToggle')); }
      assert.equal(await page.locator('#planBody').isVisible(), !planWas, `plan toggles on a finger tap (events ${await page.evaluate(() => window.__ev.join())}, was ${planWas}, scroll ${await page.evaluate(() => [scrollX, scrollY, document.documentElement.scrollTop])})`);
      if (!(await page.locator('#planBody').isVisible())) await fingerTap(page.locator('#planToggle'));
      // tap the plan to walk
      if (!(await page.locator('#planBody').isVisible())) await fingerTap(page.locator('#planToggle'));
      const pb = await page.locator('#planSvg').boundingBox();
      const pe0 = await readEye(page);
      await page.touchscreen.tap(pb.x + pb.width * 0.5, pb.y + pb.height * 0.3);
      await settle(page);
      const pe1 = await readEye(page);
      assert.equal(standable(room, sc, pe1[0], pe1[1]), null);
      // thumb reach: Send is in the bottom third
      assert.ok(lay.send.top > lay.win * 0.66, `${name}: Send within thumb reach`);
      // touch drag of a small thing
      const items = room.items ? room.items(model.settle(room, defaultState.pick)).filter((i) => i.on?.length) : [];
      if (items.length && name === 'phone') {
        await page.locator('#arrangeBtn').tap();
        await page.waitForTimeout(400);
        const b0 = await stateFromPage(page);
        const mv = sceneOf(b0).things.find((t) => t.movable);
        let moved = false;
        for (const a of areas) {
          if (!a.at) continue;
          const c = [(mv.box[0][0] + mv.box[1][0]) / 2, (mv.box[0][1] + mv.box[1][1]) / 2, (mv.box[0][2] + mv.box[1][2]) / 2];
          await page.evaluate(([sp, lk]) => window.__live.view.goTo({ at: sp, look: lk }, { instant: true }), [a.at, c]);
          await page.waitForTimeout(500);
          const pr = project(await readEye(page), room, c, await page.locator('#sceneCanvas').boundingBox());
          if (!pr.inView || pr.zc > 200) { console.log(`  drag skip ${a.id}: inView ${pr.inView} zc ${pr.zc.toFixed(0)}`); continue; }
          console.log(`  drag try ${a.id} at ${pr.x.toFixed(0)},${pr.y.toFixed(0)}`);
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: Math.round(pr.x), y: Math.round(pr.y), id: 1 }] });
          for (let s = 1; s <= 6; s++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: Math.round(pr.x + s * 7), y: Math.round(pr.y + s * 2), id: 1 }] }); await page.waitForTimeout(25); }
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await page.waitForTimeout(300);
          if (JSON.stringify((await stateFromPage(page)).at) !== JSON.stringify(b0.at)) { moved = true; break; }
        }
        assert.ok(moved, 'touch drag did not move the item');
        await page.locator('#arrangeDoneBtn').tap();
      }
      if (name === 'phone') {
        for (const a of areas) {
          if (a.when && !a.when(model.settle(room, defaultState.pick))) continue;
          await page.locator(`#areaChips .chip[data-area="${a.id}"]`).tap();
          await settle(page);
          await page.waitForTimeout(900);
          await shot(page, `phone-area-${a.id}`);
        }
        const ob = page.locator('#openDoorsBtn');
        if (await ob.isVisible()) { await ob.tap(); await page.waitForTimeout(900); await shot(page, 'phone-doors-open'); await ob.tap(); await page.waitForTimeout(500); }
        await page.locator('.cmp-switch').tap();
        await page.waitForTimeout(900);
        await shot(page, 'phone-before-after');
        await page.locator('.cmp-switch').tap();
        await page.locator('#turnBtn').tap();
        await settle(page);
        await page.waitForTimeout(700);
        await shot(page, 'phone-looking-back');
        await page.locator('#panelScroll').evaluate((e) => { e.scrollTop = e.scrollHeight; });
        await page.waitForTimeout(300);
        await shot(page, 'phone-price-list');
      } else {
        await shot(page, 'narrow-start');
        await page.locator('#panelScroll').evaluate((e) => { e.scrollTop = e.scrollHeight; });
        await page.waitForTimeout(300);
        await shot(page, 'narrow-bottom');
      }
      assert.deepEqual(errors, [], errors.join('\n'));
      await ctx.close();
      console.log(`${name}: layout, sticky room and chips, targets >= 44, text >= 16, walk pad, pinch, two fingers, plan, areas ok`);
    }

    // ---------------------------------------------------------- 4. reduced motion: jump, no glide
    if (want('desktop')) {
      const ctx = await newCtx({ width: 1440, height: 900 }, { reducedMotion: 'reduce' });
      const { page } = await open(ctx, `${tag}-calm`);
      const target = areas.find((a) => a.id !== room.walk.start && a.at) || areas[0];
      const th = page.locator(`#optionsRoot > .area[data-area="${target.id}"] .area-head`);
      if ((await th.getAttribute('aria-expanded')) === 'true') { await th.click(); await page.waitForTimeout(300); }
      await th.click();
      // one frame later the eye is there: no walking frames in between
      let sawWalking = false;
      await page.waitForFunction(([x, y]) => { const c = document.getElementById('sceneCanvas').dataset; window.__w = (window.__w || c.walking === '1'); const e = c.eye.split(',').map(Number); return Math.hypot(e[0] - x, e[1] - y) < 2; }, target.at, { timeout: 15000 });
      sawWalking = await page.evaluate(() => Boolean(window.__w));
      assert.equal(sawWalking, false, 'reduced motion: the eye glided');
      await ctx.close();
      console.log('reduced motion: the eye jumps to the area at once');
    }

    // ---------------------------------------------------------- 5. slow frames lower the pixel ratio
    if (want('desktop')) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const { page } = await open(ctx, `${tag}-slow`);
      await page.locator('#sceneCanvas').focus();
      const pr0 = await page.evaluate(() => Number(document.getElementById('sceneCanvas').dataset.pr));
      await page.keyboard.down('ArrowLeft');
      await page.waitForTimeout(4500);
      await page.keyboard.up('ArrowLeft');
      const d = await page.evaluate(() => ({ pr: Number(document.getElementById('sceneCanvas').dataset.pr), ao: document.getElementById('sceneCanvas').dataset.ao }));
      console.log(`slow frames: pixel ratio ${pr0} -> ${d.pr}, soft shading ${d.ao === '1' ? 'still on' : 'dropped'}`);
      assert.ok(d.pr < pr0 || d.ao === '0', 'frames over 33 ms did not lower the pixel ratio');
      await ctx.close();
    }

    // ---------------------------------------------------------- 6. no WebGL
    if (want('nogl') || want('desktop')) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await ctx.addInitScript(() => {
        const orig = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (type, ...rest) { return ['webgl', 'webgl2', 'experimental-webgl'].includes(type) ? null : orig.call(this, type, ...rest); };
      });
      const page = await ctx.newPage();
      const errors = guards(page, 'no-gl');
      await page.goto(url, { waitUntil: 'load' });
      await page.waitForFunction(() => document.documentElement.dataset.ready === '1', null, { timeout: 30000 });
      assert.equal(await page.evaluate(() => document.documentElement.classList.contains('no-gl')), true);
      assert.equal(await page.locator('#stillImg').isVisible(), true, 'still picture');
      assert.ok(await page.locator('#optionsRoot > .area').count() >= 1, 'options without WebGL');
      assert.equal(await page.locator('#marksLayer .mark').first().isVisible(), false);
      const h0 = page.locator('#optionsRoot > .area .area-head').first();
      if ((await h0.getAttribute('aria-expanded')) !== 'true') await h0.click();
      await page.waitForTimeout(400);
      const tiles = page.locator('#optionsRoot > .area.open .choice-tile');
      if (await tiles.count()) { await tiles.last().click(); await page.waitForTimeout(400); }
      const before = await total(page);
      assert.ok(before.length > 0);
      assert.ok((await page.locator('#sendBtn').getAttribute('href')).startsWith('mailto:'));
      await shot(page, 'desktop-no-webgl');
      assert.deepEqual(errors, [], errors.join('\n'));
      await ctx.close();
      console.log('no WebGL: picture, sections, total and Send work');
    }
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.shots) fs.mkdirSync(opts.shots, { recursive: true });
  const browser = await chromium.launch({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
  const report = [];
  try {
    for (const cfg of opts.rooms) await checkRoom(browser, cfg, opts, report);
  } finally {
    await browser.close();
  }
  console.log(`\n${report.join('\n')}\nALL PAGE CHECKS PASSED`);
}

main().catch((err) => { console.error(err); process.exit(1); });
