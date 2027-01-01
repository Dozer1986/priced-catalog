import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { buildLivePage } from '../build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIVE_DIR = path.resolve(HERE, '..');

function parseArgs(argv) {
  const out = {
    html: '',
    room: '',
    model: path.join(LIVE_DIR, 'model.js'),
    prices: '',
    still: '',
    shots: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--html') out.html = path.resolve(argv[++i]);
    else if (a === '--room') out.room = path.resolve(argv[++i]);
    else if (a === '--model') out.model = path.resolve(argv[++i]);
    else if (a === '--prices') out.prices = path.resolve(argv[++i]);
    else if (a === '--still') out.still = path.resolve(argv[++i]);
    else if (a === '--shots') out.shots = path.resolve(argv[++i]);
  }
  if (!out.html && !out.room) {
    out.room = path.join(LIVE_DIR, 'example/room.mjs');
    if (!out.prices) out.prices = path.join(LIVE_DIR, 'example/prices.json');
  } else if (out.room && !out.prices) {
    const beside = path.join(path.dirname(out.room), 'prices.json');
    if (fs.existsSync(beside)) out.prices = beside;
  }
  return out;
}

const FALLBACK_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP49vELAAW3Av2808s9AAAAAElFTkSuQmCC';

function parseMoney(txt) {
  const m = String(txt || '').replace(/,/g, '').match(/-?\d+/);
  return m ? Number(m[0]) : NaN;
}

async function clickFourCorners(page, locator, label, verifyFn) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  assert.ok(box && box.width >= 10 && box.height >= 10, `${label}: missing or tiny bounding box`);
  const pts = [
    [box.x + 3, box.y + 3],
    [box.x + box.width - 3, box.y + 3],
    [box.x + 3, box.y + box.height - 3],
    [box.x + box.width - 3, box.y + box.height - 3],
  ];
  for (const [idx, [x, y]] of pts.entries()) {
    await page.mouse.click(x, y);
    await page.waitForTimeout(45);
    if (verifyFn) await verifyFn(idx);
  }
}

function startStaticServer(dir) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      const file = path.join(dir, reqPath === '/' ? 'index.html' : reqPath);
      if (!file.startsWith(dir) || !fs.existsSync(file)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/index.html` });
    });
  });
}

function projectPoint(viewDef, pt, cvBox) {
  const f = viewDef.from;
  const t = viewDef.to;
  const fwd = [t[0] - f[0], t[2] - f[2], t[1] - f[1]];
  const fl = Math.hypot(...fwd);
  const fn = fwd.map((v) => v / fl);
  const up = [0, 1, 0];
  const rx = fn[1] * up[2] - fn[2] * up[1];
  const ry = fn[2] * up[0] - fn[0] * up[2];
  const rz = fn[0] * up[1] - fn[1] * up[0];
  const rl = Math.hypot(rx, ry, rz);
  const right = [rx / rl, ry / rl, rz / rl];
  const camUp = [
    right[1] * fn[2] - right[2] * fn[1],
    right[2] * fn[0] - right[0] * fn[2],
    right[0] * fn[1] - right[1] * fn[0],
  ];
  const rel = [pt[0] - f[0], pt[2] - f[2], pt[1] - f[1]];
  const zCam = rel[0] * fn[0] + rel[1] * fn[1] + rel[2] * fn[2];
  const xCam = rel[0] * right[0] + rel[1] * right[1] + rel[2] * right[2];
  const yCam = rel[0] * camUp[0] + rel[1] * camUp[1] + rel[2] * camUp[2];
  const tanHalf = Math.tan(((viewDef.fov || 46) * Math.PI) / 360);
  const aspect = cvBox.width / cvBox.height;
  const nx = 0.5 + (xCam / (zCam * tanHalf * aspect)) * 0.5;
  const ny = 0.5 - (yCam / (zCam * tanHalf)) * 0.5;
  return {
    zCam,
    nx,
    ny,
    x: cvBox.x + nx * cvBox.width,
    y: cvBox.y + ny * cvBox.height,
    inView: zCam > 1 && nx > 0.02 && nx < 0.98 && ny > 0.02 && ny < 0.98,
  };
}

async function sampleCanvasStats(page) {
  return page.evaluate(() => {
    const cv = document.getElementById('sceneCanvas');
    const c = document.createElement('canvas');
    c.width = 160;
    c.height = 120;
    const ctx = c.getContext('2d');
    ctx.drawImage(cv, 0, 0, 160, 120);
    const d = ctx.getImageData(0, 0, 160, 120).data;
    let min = [255, 255, 255];
    let max = [0, 0, 0];
    const buckets = new Set();
    for (let i = 0; i < d.length; i += 4) {
      for (let k = 0; k < 3; k++) {
        if (d[i + k] < min[k]) min[k] = d[i + k];
        if (d[i + k] > max[k]) max[k] = d[i + k];
      }
      buckets.add(`${d[i] >> 4},${d[i + 1] >> 4},${d[i + 2] >> 4}`);
    }
    return {
      data: Array.from(d),
      range: Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]),
      buckets: buckets.size,
    };
  });
}

async function sampleCanvasRegion(page, nx, ny, half = 3) {
  return page.evaluate(({ nx: ux, ny: uy, half: h }) => {
    const cv = document.getElementById('sceneCanvas');
    const c = document.createElement('canvas');
    c.width = 160;
    c.height = 120;
    const ctx = c.getContext('2d');
    ctx.drawImage(cv, 0, 0, 160, 120);
    const cx = Math.max(0, Math.min(159, Math.round(ux * 159)));
    const cy = Math.max(0, Math.min(119, Math.round(uy * 119)));
    const x0 = Math.max(0, cx - h), y0 = Math.max(0, cy - h);
    const x1 = Math.min(159, cx + h), y1 = Math.min(119, cy + h);
    const d = ctx.getImageData(x0, y0, x1 - x0 + 1, y1 - y0 + 1).data;
    let r = 0, g = 0, b = 0, n = d.length / 4;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; }
    return [r / n, g / n, b / n];
  }, { nx, ny, half });
}

function diffFraction(a, b) {
  let changed = 0;
  const total = a.length / 4;
  for (let i = 0; i < a.length; i += 4) {
    const delta = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    if (delta > 24) changed++;
  }
  return changed / total;
}

async function run() {
  const cfg = parseArgs(process.argv.slice(2));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-live-check-'));
  const shotsDir = cfg.shots || path.join(tmpDir, 'shots');
  fs.mkdirSync(shotsDir, { recursive: true });

  let serveDir = tmpDir;
  if (cfg.html) {
    assert.ok(fs.existsSync(cfg.html), `HTML file not found: ${cfg.html}`);
    fs.copyFileSync(cfg.html, path.join(tmpDir, 'index.html'));
    const bytes = fs.statSync(cfg.html).size;
    console.log(`Checking ${cfg.html} (${(bytes / 1e6).toFixed(2)} MB)`);
    assert.ok(bytes < 2_000_000, `Output HTML exceeds 2 MB (${bytes} bytes)`);
  } else {
    const stillPath = cfg.still || path.join(tmpDir, 'still.png');
    if (!cfg.still) fs.writeFileSync(stillPath, Buffer.from(FALLBACK_PNG_B64, 'base64'));
    const outHtml = path.join(tmpDir, 'index.html');
    const buildRes = await buildLivePage({
      roomPath: cfg.room,
      pricesPath: cfg.prices,
      modelPath: cfg.model,
      outPath: outHtml,
      to: ['a@example.com', 'b@example.com'],
      stillPath,
      post: false,
    });
    console.log(`Built ${outHtml} (${(buildRes.bytes / 1e6).toFixed(2)} MB)`);
    assert.ok(buildRes.bytes < 2_000_000, `Output HTML exceeds 2 MB (${buildRes.bytes} bytes)`);
  }

  const room = cfg.room ? (await import(pathToFileURL(cfg.room).href)).default : null;
  const model = await import(pathToFileURL(cfg.model).href);
  const prices = cfg.prices && fs.existsSync(cfg.prices) ? JSON.parse(fs.readFileSync(cfg.prices, 'utf8')) : {};

  const { server, url } = await startStaticServer(serveDir);
  const browser = await chromium.launch({
    headless: true,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'],
  });

  const attachGuards = (page, tag) => {
    const errors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`[${tag} console.error] ${msg.text()}`);
    });
    page.on('pageerror', (err) => {
      errors.push(`[${tag} pageerror] ${err.message}`);
    });
    page.on('request', (req) => {
      const u = req.url();
      const allowed = u.startsWith('http://127.0.0.1:') || u.startsWith('data:') || u.startsWith('blob:');
      if (!allowed) errors.push(`[${tag} outside request] ${u}`);
    });
    return errors;
  };

  try {
    // 1. Desktop 1440x900
    const deskCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await deskCtx.newPage();
    const deskErrors = attachGuards(page, 'desktop');

    await page.goto(url, { waitUntil: 'networkidle' });
    await page.waitForTimeout(400);

    // No page error at start
    assert.deepEqual(deskErrors, [], `Errors at start:\n${deskErrors.join('\n')}`);

    // No horizontal scroll
    const deskOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(deskOverflow, false, 'Desktop horizontal overflow detected');

    // WebGL active & canvas not one color at start
    const hasGl = await page.evaluate(() => !document.documentElement.classList.contains('no-gl'));
    assert.equal(hasGl, true, 'Expected WebGL to be active in headless SwiftShader');
    const startCanvas = await sampleCanvasStats(page);
    assert.ok(startCanvas.range > 30 && startCanvas.buckets > 10, `Canvas looks flat/single color at start (range=${startCanvas.range}, buckets=${startCanvas.buckets})`);

    // Exactly one look chosen at start (when looks exist)
    const lookCount = await page.locator('.look-tile').count();
    if (lookCount > 0) {
      const pressedAtStart = await page.locator('.look-tile[aria-pressed="true"]').count();
      assert.equal(pressedAtStart, 1, `Expected exactly 1 look chosen at start, got ${pressedAtStart}`);
    }

    await page.screenshot({ path: path.join(shotsDir, 'desktop-initial.png') });

    const readStateFromUrl = async (p = page) => {
      const hash = await p.evaluate(() => location.hash);
      assert.ok(hash.startsWith('#d='), 'Expected #d= hash state');
      const decoded = model.decode(hash.slice(3));
      return room ? model.normalize(room, decoded) : decoded;
    };

    const verifyTotalMatchesPrice = async (p = page) => {
      if (!room) return;
      await p.waitForTimeout(420);
      const st = await readStateFromUrl(p);
      const pr = model.price(room, prices, st);
      const txt = (await p.locator('#totalValue').textContent()).trim();
      const pricedCount = pr.lines.length - (pr.open ? pr.open.length : pr.lines.filter((l) => l.amount == null).length);
      if (pr.lines.length > 0 && pricedCount === 0) {
        assert.equal(txt, 'Price to come', `Expected "Price to come", got "${txt}"`);
      } else {
        const shown = parseMoney(txt);
        assert.equal(shown, pr.total, `Displayed total ${shown} !== price() ${pr.total}`);
      }
    };

    await verifyTotalMatchesPrice();

    // Test every look tile (4 corners) & verify exactly 1 look is pressed
    for (let i = 0; i < lookCount; i++) {
      await clickFourCorners(page, page.locator('.look-tile').nth(i), `look[${i}]`, async () => {
        const pressed = await page.locator('.look-tile').nth(i).getAttribute('aria-pressed');
        assert.equal(pressed, 'true', `look[${i}] not active after corner click`);
        const totalPressed = await page.locator('.look-tile[aria-pressed="true"]').count();
        assert.equal(totalPressed, 1, `Expected 1 look pressed after clicking look[${i}], got ${totalPressed}`);
      });
      await verifyTotalMatchesPrice();
    }

    // Test view tabs (4 corners)
    const tabCount = await page.locator('.view-tab').count();
    for (let i = 0; i < tabCount; i++) {
      await clickFourCorners(page, page.locator('.view-tab').nth(i), `viewTab[${i}]`, async () => {
        const sel = await page.locator('.view-tab').nth(i).getAttribute('aria-selected');
        assert.equal(sel, 'true', `viewTab[${i}] not selected after corner click`);
      });
    }

    // Test choice tiles (4 corners on visible radio tiles)
    const choiceCount = await page.locator('.choice-tile').count();
    for (let i = 0; i < choiceCount; i++) {
      const tile = page.locator('.choice-tile').nth(i);
      if (!(await tile.isVisible())) continue;
      await clickFourCorners(page, tile, `choice[${i}]`, async () => {
        const chk = await tile.locator('input').isChecked();
        assert.equal(chk, true, `choice[${i}] not checked after corner click`);
      });
      await verifyTotalMatchesPrice();
    }

    // Test toggle tiles (4 corners)
    const toggleCount = await page.locator('.toggle-tile').count();
    for (let i = 0; i < toggleCount; i++) {
      const tile = page.locator('.toggle-tile').nth(i);
      if (!(await tile.isVisible())) continue;
      const before = await tile.locator('input').isChecked();
      await clickFourCorners(page, tile, `toggle[${i}]`, async (cornerIdx) => {
        const now = await tile.locator('input').isChecked();
        const expected = cornerIdx % 2 === 0 ? !before : before;
        assert.equal(now, expected, `toggle[${i}] corner ${cornerIdx} failed`);
      });
      await verifyTotalMatchesPrice();
    }

    // Test stepper buttons (4 corners) & Undo return to exact state
    const stepCards = page.locator('.stepper-card');
    const stepCount = await stepCards.count();
    for (let s = 0; s < stepCount; s++) {
      const card = stepCards.nth(s);
      if (!(await card.isVisible())) continue;
      const decBtn = card.locator('.step-btn').nth(0);
      const incBtn = card.locator('.step-btn').nth(1);
      if (await incBtn.isDisabled()) {
        await decBtn.click();
        await page.waitForTimeout(40);
      }
      if (await incBtn.isEnabled()) {
        const base = await readStateFromUrl();
        await clickFourCorners(page, incBtn, `stepper[${s}]+`, async () => {
          const changed = await readStateFromUrl();
          assert.notDeepEqual(changed, base, `stepper[${s}]+ corner did not change state`);
          await page.locator('#undoBtn').click();
          await page.waitForTimeout(30);
          const restored = await readStateFromUrl();
          assert.deepEqual(restored, base, `Undo after stepper[${s}]+ did not restore state`);
        });
      }
      if (await decBtn.isDisabled()) {
        await incBtn.click();
        await page.waitForTimeout(40);
      }
      if (await decBtn.isEnabled()) {
        const base = await readStateFromUrl();
        await clickFourCorners(page, decBtn, `stepper[${s}]-`, async () => {
          const changed = await readStateFromUrl();
          assert.notDeepEqual(changed, base, `stepper[${s}]- corner did not change state`);
          await page.locator('#undoBtn').click();
          await page.waitForTimeout(30);
          const restored = await readStateFromUrl();
          assert.deepEqual(restored, base, `Undo after stepper[${s}]- did not restore state`);
        });
      }
    }
    await verifyTotalMatchesPrice();

    // Return to first look (or reset) so doors, drawers, and items are visible for interaction checks
    await page.locator('#resetBtn').click();
    await page.waitForTimeout(350);

    // Test before/after toggle & slider grip (4 corners)
    await clickFourCorners(page, page.locator('.cmp-switch'), 'compareSwitch', null);
    if (!(await page.locator('#compareToggle').isChecked())) {
      await page.locator('.cmp-switch').click();
    }
    assert.equal(await page.locator('#compareLayer').isVisible(), true);
    const gripBox = await page.locator('#compareGrip').boundingBox();
    assert.ok(gripBox, 'Compare grip missing');
    await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(gripBox.x - 60, gripBox.y + gripBox.height / 2);
    await page.mouse.up();
    await page.locator('.cmp-switch').click();

    // Test door tap, drawer tap, and "Open all doors" button
    if (room) {
      // Pick a look that has drawers if the default state doesn't have one
      const st0 = await readStateFromUrl();
      let scene0 = model.build(room, st0);
      if (!scene0.things.some((t) => t.open?.type === 'slide') && room.looks) {
        const lookWithDrawer = room.looks.find((lk) =>
          model.build(room, { v: 1, pick: lk.pick || {}, at: {}, pins: [] }).things.some((t) => t.open?.type === 'slide')
        );
        if (lookWithDrawer) {
          await page.locator(`.look-tile[data-look-id="${lookWithDrawer.id}"]`).click();
          await page.waitForTimeout(350);
          scene0 = model.build(room, await readStateFromUrl());
        }
      }
      await page.locator('.view-tab').first().click();
      await page.waitForTimeout(450);

      const firstView = Object.values(room.views || {})[0];
      const cvBox = await page.locator('#sceneCanvas').boundingBox();

      // Tap a hinged door (prefer one hiding an item behind it, e.g., door-net-2 or first hinge door)
      const hingeDoors = scene0.things.filter((t) => t.open?.type === 'hinge');
      if (hingeDoors.length && firstView) {
        const door = hingeDoors.find((d) => d.id.includes('net')) || hingeDoors[0];
        const pt = [
          (door.box[0][0] + door.box[1][0]) / 2,
          door.box[1][1],
          (door.box[0][2] + door.box[1][2]) / 2,
        ];
        const proj = projectPoint(firstView, pt, cvBox);
        // If there is a thing directly behind this door (x overlaps door x-range, y < door.box[0][1]), check it becomes visible.
        const behind = scene0.things.find((t) =>
          t.id !== door.id &&
          t.group !== 'shell' &&
          t.box[0][0] < door.box[1][0] && t.box[1][0] > door.box[0][0] &&
          t.box[1][1] <= door.box[0][1] + 0.5 &&
          t.box[0][2] < door.box[1][2] && t.box[1][2] > door.box[0][2] &&
          (t.movable || t.id === 'erv')
        );
        const checkPt = behind
          ? [(behind.box[0][0] + behind.box[1][0]) / 2, behind.box[1][1], (behind.box[0][2] + behind.box[1][2]) / 2]
          : pt;
        const checkProj = projectPoint(firstView, checkPt, cvBox);
        if (proj.inView && checkProj.inView) {
          const beforeDoor = await sampleCanvasStats(page);
          const beforeRegion = await sampleCanvasRegion(page, checkProj.nx, checkProj.ny, 2);
          await page.mouse.click(proj.x, proj.y);
          await page.waitForTimeout(600);
          const afterDoor = await sampleCanvasStats(page);
          const afterRegion = await sampleCanvasRegion(page, checkProj.nx, checkProj.ny, 2);
          const diff = diffFraction(beforeDoor.data, afterDoor.data);
          assert.ok(diff > 0.004, `Tapping door ${door.id} did not change canvas picture (diff=${diff})`);
          const pixDiff = Math.abs(beforeRegion[0] - afterRegion[0]) + Math.abs(beforeRegion[1] - afterRegion[1]) + Math.abs(beforeRegion[2] - afterRegion[2]);
          assert.ok(pixDiff > 10, `Thing behind door ${door.id} did not become visible (region diff=${pixDiff.toFixed(1)})`);
          // Close the door back
          await page.mouse.click(proj.x, proj.y);
          await page.waitForTimeout(500);
        }
      }

      // Tap a sliding drawer if present
      const drawers = scene0.things.filter((t) => t.open?.type === 'slide');
      if (drawers.length && firstView) {
        const dr = drawers[0];
        const pt = [
          (dr.box[0][0] + dr.box[1][0]) / 2,
          dr.box[1][1],
          (dr.box[0][2] + dr.box[1][2]) / 2,
        ];
        const proj = projectPoint(firstView, pt, cvBox);
        if (proj.inView) {
          const beforeDrawer = await sampleCanvasStats(page);
          await page.mouse.click(proj.x, proj.y);
          await page.waitForTimeout(550);
          const afterDrawer = await sampleCanvasStats(page);
          const diff = diffFraction(beforeDrawer.data, afterDrawer.data);
          assert.ok(diff > 0.002, `Tapping drawer ${dr.id} did not change canvas picture (diff=${diff})`);
        }
      }

      // "Open all doors" button
      const openBtn = page.locator('#openDoorsBtn');
      if (await openBtn.isVisible()) {
        if ((await openBtn.getAttribute('aria-pressed')) === 'true') {
          await openBtn.click();
          await page.waitForTimeout(550);
        }
        const beforeAll = await sampleCanvasStats(page);
        await openBtn.click();
        await page.waitForTimeout(600);
        assert.equal(await openBtn.getAttribute('aria-pressed'), 'true', 'Open all doors button not pressed');
        const afterAll = await sampleCanvasStats(page);
        assert.ok(diffFraction(beforeAll.data, afterAll.data) > 0.005, 'Open all doors did not change canvas');
        await openBtn.click();
        await page.waitForTimeout(550);
        assert.equal(await openBtn.getAttribute('aria-pressed'), 'false', 'Open all doors did not toggle off');
      }
    }

    // Test mouse drag of movable item in Arrange mode
    const curDeskState = await readStateFromUrl();
    const hasItems = room ? room.items(model.settle(room, curDeskState.pick)).some((it) => it.on && it.on.length) : false;
    if (hasItems && room) {
      await page.locator('.view-tab').first().click();
      await page.waitForTimeout(350);
      await page.locator('#arrangeBtn').click();
      await page.waitForTimeout(100);
      const stateBeforeDrag = await readStateFromUrl();
      await page.locator('#rotateItemBtn').click();
      const stateAfterRot = await readStateFromUrl();
      assert.notDeepEqual(stateAfterRot.at, stateBeforeDrag.at, 'Rotate did not update item state');
      await page.keyboard.press('ArrowRight');
      const stateAfterArrow = await readStateFromUrl();
      assert.notDeepEqual(stateAfterArrow.at, stateAfterRot.at, 'Arrow key did not move item');

      const cvBox = await page.locator('#sceneCanvas').boundingBox();
      const firstView = Object.values(room.views || {})[0];
      const sceneNow = model.build(room, stateAfterArrow);
      const centerOf = (t) => [
        (t.box[0][0] + t.box[1][0]) / 2,
        (t.box[0][1] + t.box[1][1]) / 2,
        (t.box[0][2] + t.box[1][2]) / 2,
      ];
      const firstMovable = sceneNow.things.find((t) => t.movable && (!firstView || projectPoint(firstView, centerOf(t), cvBox).inView));
      let draggedByMouse = false;
      if (firstMovable && firstView) {
        const proj = projectPoint(firstView, centerOf(firstMovable), cvBox);
        if (proj.inView) {
          await page.mouse.move(proj.x, proj.y);
          await page.mouse.down();
          await page.mouse.move(proj.x + 48, proj.y + 16, { steps: 6 });
          await page.mouse.up();
          await page.waitForTimeout(150);
          const afterMouse = await readStateFromUrl();
          assert.notDeepEqual(afterMouse.at, stateAfterArrow.at, 'Mouse drag did not move item');
          draggedByMouse = true;
        }
      }
      assert.equal(draggedByMouse, true, 'Could not target movable item for mouse drag');

      await page.locator('#putBackBtn').click();
      await page.locator('#arrangeDoneBtn').click();
    }

    // Test Pin placement + XSS safety + mailto link body length
    await page.locator('#pinModeBtn').click();
    const cvBox = await page.locator('#sceneCanvas').boundingBox();
    await page.mouse.click(cvBox.x + cvBox.width * 0.5, cvBox.y + cvBox.height * 0.5);
    await page.waitForTimeout(150);
    const pinCards = page.locator('.pin-card');
    assert.equal(await pinCards.count(), 1, 'Pin card was not created');
    const pinText = 'Move outlet slightly <img src=x onerror=window.__xss=1>';
    await pinCards.first().locator('textarea').fill(pinText);
    await pinCards.first().locator('textarea').blur();
    await page.waitForTimeout(80);
    assert.equal(await page.evaluate(() => window.__xss || 0), 0, 'XSS triggered via pin text!');
    assert.equal(await page.locator('.pin-dot').count(), 1, '3D pin dot did not render on viewport');

    const mailtoHref = await page.locator('#sendBtn').getAttribute('href');
    assert.ok(mailtoHref && mailtoHref.startsWith('mailto:'), `Bad mailto: ${mailtoHref}`);
    const parsedMailto = new URL(mailtoHref);
    const mailBody = parsedMailto.searchParams.get('body') || '';
    assert.ok(mailBody.length > 20 && mailBody.length <= 1800, `Mail body length invalid: ${mailBody.length}`);
    assert.ok(mailBody.includes('#d='), 'Mail body missing #d= state link');

    await page.screenshot({ path: path.join(shotsDir, 'desktop-pins.png') });

    // Link round trip
    const roundTripUrl = await page.evaluate(() => location.href);
    const stateBeforeReload = await readStateFromUrl();
    const page2 = await deskCtx.newPage();
    const rtErrors = attachGuards(page2, 'roundtrip');
    await page2.goto(roundTripUrl, { waitUntil: 'networkidle' });
    await page2.waitForTimeout(350);
    const stateAfterReload = await readStateFromUrl(page2);
    assert.deepEqual(stateAfterReload, stateBeforeReload, 'Link round trip changed state');
    assert.equal(await page2.locator('.pin-card textarea').first().inputValue(), pinText, 'Link round trip lost pin text');
    assert.equal(await page2.evaluate(() => window.__xss || 0), 0, 'XSS triggered after link reload!');
    await page2.close();
    deskErrors.push(...rtErrors);

    assert.deepEqual(deskErrors, [], `Desktop errors:\n${deskErrors.join('\n')}`);
    await deskCtx.close();

    // 2. Phone 390x844 with touch
    const phoneCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const pPage = await phoneCtx.newPage();
    const phoneErrors = attachGuards(pPage, 'phone');

    await pPage.goto(url, { waitUntil: 'networkidle' });
    await pPage.waitForTimeout(400);
    assert.deepEqual(phoneErrors, [], `Phone errors at start:\n${phoneErrors.join('\n')}`);

    const phoneOverflow = await pPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(phoneOverflow, false, 'Phone horizontal overflow detected');

    // Phone: 3D viewport >= 45% height, compact stage-bar underneath
    const vpBox = await pPage.locator('#viewport').boundingBox();
    const barBox = await pPage.locator('.stage-bar').boundingBox();
    assert.ok(vpBox && vpBox.height >= 844 * 0.45, `Phone 3D height ${vpBox?.height} < 45% of 844 (${844 * 0.45})`);
    assert.ok(barBox && barBox.height <= 80, `Phone stage-bar too tall: ${barBox?.height}`);

    // Touch drag item in Arrange mode
    if (hasItems && room) {
      await pPage.locator('#arrangeBtn').tap();
      await pPage.waitForTimeout(200);
      const beforeTouchState = await readStateFromUrl(pPage);
      const box = await pPage.locator('#sceneCanvas').boundingBox();
      const firstView = Object.values(room.views || {})[0];
      const sceneNow = model.build(room, beforeTouchState);
      const centerOf = (t) => [
        (t.box[0][0] + t.box[1][0]) / 2,
        (t.box[0][1] + t.box[1][1]) / 2,
        (t.box[0][2] + t.box[1][2]) / 2,
      ];
      const firstMovable = sceneNow.things.find((t) => t.movable && (!firstView || projectPoint(firstView, centerOf(t), box).inView));
      let sx = box.x + box.width * 0.65;
      let sy = box.y + box.height * 0.55;
      if (firstMovable && firstView) {
        const proj = projectPoint(firstView, centerOf(firstMovable), box);
        sx = proj.x;
        sy = proj.y;
      }
      const cdp = await phoneCtx.newCDPSession(pPage);
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: Math.round(sx), y: Math.round(sy), id: 1 }],
      });
      for (let step = 1; step <= 5; step++) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: Math.round(sx - step * 8), y: Math.round(sy + step * 3), id: 1 }],
        });
        await pPage.waitForTimeout(20);
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await pPage.waitForTimeout(150);
      const afterTouchState = await readStateFromUrl(pPage);
      assert.notDeepEqual(afterTouchState.at, beforeTouchState.at, 'Touch drag did not move item');
      await pPage.locator('#arrangeDoneBtn').tap();
    }

    await pPage.screenshot({ path: path.join(shotsDir, 'phone-initial.png') });
    await pPage.locator('#sendSection').scrollIntoViewIfNeeded();
    await pPage.waitForTimeout(150);
    await pPage.screenshot({ path: path.join(shotsDir, 'phone-options.png') });

    assert.deepEqual(phoneErrors, [], `Phone errors:\n${phoneErrors.join('\n')}`);
    await phoneCtx.close();

    // 3. WebGL off check
    const noGlCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await noGlCtx.addInitScript(() => {
      const orig = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
        if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') return null;
        return orig.call(this, type, ...rest);
      };
    });
    const ngPage = await noGlCtx.newPage();
    const ngErrors = attachGuards(ngPage, 'no-gl');
    await ngPage.goto(url, { waitUntil: 'networkidle' });
    await ngPage.waitForTimeout(200);

    const isNoGl = await ngPage.evaluate(() => document.documentElement.classList.contains('no-gl'));
    assert.equal(isNoGl, true, 'WebGL-off class .no-gl not applied');
    const stillHasSrc = await ngPage.evaluate(() => Boolean(document.getElementById('stillImg')?.getAttribute('src')));
    if (stillHasSrc) {
      assert.equal(await ngPage.locator('#stillImg').isVisible(), true, 'Fallback still image not visible');
    } else {
      assert.equal(await ngPage.locator('#stillFallback').isVisible(), true, 'Fallback message not visible');
    }
    if (lookCount > 0) {
      await ngPage.locator('.look-tile').last().click();
      await verifyTotalMatchesPrice(ngPage);
    }
    assert.ok((await ngPage.locator('#sendBtn').getAttribute('href')).startsWith('mailto:'), 'Send button broken in WebGL-off mode');
    await ngPage.screenshot({ path: path.join(shotsDir, 'desktop-no-webgl.png') });

    assert.deepEqual(ngErrors, [], `No-WebGL errors:\n${ngErrors.join('\n')}`);
    await noGlCtx.close();

    console.log('ALL PLAYWRIGHT CHECKS PASSED');
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
