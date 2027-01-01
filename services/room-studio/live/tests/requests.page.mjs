// node tests/requests.page.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { buildLivePage } from '../build.mjs';
import { decode, encode, normalize } from '../model.js';
import room from '../example/room.mjs';

const live = path.resolve(import.meta.dirname, '..');
const out = path.join(import.meta.dirname, 'out');
fs.mkdirSync(out, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'room-requests-'));
for (const post of [true, false]) {
  await buildLivePage({
    post, roomPath: path.join(live, 'example/room.mjs'), pricesPath: path.join(live, 'example/prices.json'),
    modelPath: path.join(live, 'model.js'), outPath: path.join(tmp, post ? 'index.html' : 'email.html'),
    to: ['studio@example.com'],
  });
}

const server = http.createServer(async (req, res) => {
  const json = (data, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  if (req.url === '/' || req.url === '/email.html') {
    res.setHeader('Content-Type', 'text/html');
    return fs.createReadStream(path.join(tmp, req.url === '/' ? 'index.html' : 'email.html')).pipe(res);
  }
  if (req.url === '/requests') {
    service.polls++;
    return service.offline ? json({}, 503) : json(service.rows);
  }
  if (req.url === '/request' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    service.posts.push(payload);
    if (service.refuse) return json({}, 429);
    const id = crypto.randomUUID();
    service.rows.unshift({ ...payload, id, created: Math.floor(Date.now() / 1000), status: 'new',
      note: 'We got your request.', photos: [], prices: {}, extra: null });
    return json({ id }, 201);
  }
  if (req.url.startsWith('/photo/')) {
    service.images.push(req.url);
    res.setHeader('Content-Type', 'image/jpeg');
    return res.end(service.jpeg);
  }
  res.writeHead(404).end();
});
let service;
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });

async function corner(control, right = false) {
  const box = await control.boundingBox();
  assert.ok(box.width >= 44 && box.height >= 44);
  const position = right ? { x: box.width - 8, y: box.height - 8 } : { x: 8, y: 8 };
  await control.click({ position });
}

async function check(viewport) {
  service = { rows: [], posts: [], polls: 0, images: [] };
  const errors = [];
  const page = await browser.newPage({ viewport, hasTouch: viewport.width < 500, reducedMotion: 'reduce' });
  page.setDefaultTimeout(12000);
  page.on('pageerror', e => errors.push(e.message));
  const loc = selector => page.locator(selector);
  const design = () => decode(new URL(page.url()).hash.slice(3));
  const initial = normalize(room, { pins: [{ n: 7, thing: 'cabinet', p: [36, 22, 30], text: 'Add a handle' }] });
  const hash = '#d=' + encode(initial);
  const shot = name => page.screenshot({ path: path.join(out, `requests-${viewport.width}-${name}.png`) });
  await page.clock.install();
  await page.goto(origin + '/' + hash);
  await page.waitForSelector('html[data-ready="1"]');
  if (await loc('#firstHint').isVisible()) await loc('#hintOk').click();
  await loc('#loading').waitFor({ state: 'hidden' });
  assert.equal(service.polls, 1);
  assert.equal(await loc('#picturesSection').isVisible(), false);
  const send = loc('#sendBtn');
  const email = loc('#emailRequest');
  const total = loc('#totalValue');
  const base = await total.innerText();
  // The fake serves real JPEGs of the bundled example room.
  service.jpeg = await loc('#viewport').screenshot({ type: 'jpeg' });
  assert.equal(service.jpeg.readUInt16BE(0), 0xffd8);
  service.refuse = true;
  await corner(send);
  await page.getByText(/could not confirm/).waitFor();
  assert.deepEqual(design(), initial);
  const mail = await email.getAttribute('href');
  await email.evaluate(a => a.onclick = event => { event.preventDefault(); a.dataset.clicked = 'yes'; });
  await corner(email);
  assert.equal(await email.getAttribute('data-clicked'), 'yes');
  assert.ok(mail.startsWith('mailto:studio@example.com?'));
  assert.ok(new URL(mail).searchParams.get('body').includes(hash));
  await page.waitForSelector('#sendBtn:enabled');
  await shot('failure');

  service.refuse = false;
  await send.dblclick({ position: { x: 12, y: 12 } });
  await page.getByText('Sent. Your pictures take about 5 minutes.', { exact: true }).waitFor();
  assert.equal(await email.innerText(), 'Also email it to us');
  assert.equal(await email.getAttribute('href'), mail);
  await email.evaluate(a => { delete a.dataset.clicked; });
  await corner(email, true);
  assert.equal(await email.getAttribute('data-clicked'), 'yes');
  await page.waitForSelector('#sendBtn:enabled');
  await shot('sent');
  await page.getByText('We got your request.').waitFor();
  assert.equal(service.posts.length, 2);
  assert.equal(service.rows.length, 1);
  const sent = service.posts[1];
  assert.deepEqual(Object.keys(sent).sort(), ['link', 'state', 'total']);
  assert.equal(sent.link, origin + '/' + hash);
  assert.deepEqual(sent.state, initial);
  assert.equal(sent.total, Number(base.replace(/[$,]/g, '')));
  assert.equal(service.polls, 2);
  const row = service.rows[0];
  const card = loc('.version').first();
  assert.ok((await card.innerText()).includes(base));
  service.offline = true;
  const failedPoll = page.waitForResponse(r => r.url() === origin + '/requests' && r.status() === 503);
  await page.clock.fastForward(20000);
  await failedPoll;
  assert.equal(service.polls, 3);
  assert.ok(await card.isVisible());
  service.offline = false;
  const extra = { hide: ['door-1'] };
  const amount = 37.25;
  Object.assign(row, {
    status: 'ready', extra, prices: { 7: amount }, note: 'Your pictures are ready.',
    photos: [0, 1, 2].map(i => row.id + '/' + i),
  });
  await page.clock.fastForward(20000);
  await loc('#picturesSection').evaluate(section => section.scrollIntoView({ block: 'start' }));
  const photos = loc('.photos button');
  await photos.nth(2).waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('.photos img')].every(i => i.naturalWidth > 0));
  assert.deepEqual(service.images.sort(), row.photos.map(s => '/photo/' + s));
  assert.equal(await card.locator('p').textContent(), row.note);
  assert.equal(await card.locator('b').count(), 0);
  const tag = loc('.pin-price-tag');
  assert.equal(await tag.innerText(), '$' + amount);
  const quoted = await total.innerText();
  assert.equal(quoted, '$' + (sent.total + amount));
  await shot('ready');
  // the list adds up to the total, and a wish's price stays out of what the other choices cost
  const listed = () => page.$$eval('.line-sub', (els) => els.reduce((t, e) => t + Number(e.dataset.sum), 0));
  assert.equal(await listed(), sent.total + amount);
  await page.clock.fastForward(1000);
  const deltas = () => page.$$eval('.choice-price, .step-note', (els) => els.map((e) => e.textContent));
  const priced = await deltas();
  for (let i = 0; i < 3; i++) {
    await corner(photos.nth(i), i === 1);
    const view = loc('dialog[open]');
    await view.waitFor();
    assert.equal(await view.locator('img').getAttribute('src'), origin + '/photo/' + row.photos[i]);
    if (i === 0) {
      await view.locator('img').evaluate(img => img.decode());
      await shot('large');
      await corner(loc('#closePhoto'), true);
    } else if (i === 1) await page.keyboard.press('Escape');
    else await page.mouse.click(1, 1);
    await view.waitFor({ state: 'hidden' });
    assert.ok(await photos.nth(i).evaluate(el => el === document.activeElement));
  }

  const input = loc('.pin-input');
  await input.fill('Change the handle');
  assert.equal(await tag.innerText(), 'Aaron will price this');
  assert.equal(await total.innerText(), base);
  assert.equal(await listed(), sent.total);
  await page.clock.fastForward(1000);
  assert.deepEqual(await deltas(), priced);
  await corner(card.getByRole('button', { name: 'Open this version' }), true);
  assert.deepEqual(design(), { ...initial, extra });
  assert.equal(await total.innerText(), quoted);
  await loc('#undoBtn').click();
  assert.equal(design().pins[0].text, 'Change the handle');
  assert.equal(design().extra, undefined);
  assert.equal(await total.innerText(), base);
  await corner(card);
  assert.deepEqual(design(), { ...initial, extra });
  await loc('#pinsSection').evaluate(section => section.scrollIntoView({ block: 'start' }));
  await shot('price');
  await input.fill('Other finish');
  assert.deepEqual(design().extra, extra);
  assert.equal(await total.innerText(), base);
  const older = { ...row, id: crypto.randomUUID(), created: row.created - 86400, photos: [],
    state: { ...initial, pick: { color: 'sage' } }, extra: null, prices: {}, note: 'Ready. <b>New handle</b>' };
  service.rows.push(older);
  await page.clock.fastForward(280000);
  assert.equal(service.polls, 4);
  await page.clock.fastForward(20000);
  await page.getByText(older.note, { exact: true }).waitFor();
  assert.equal(service.polls, 5);
  assert.deepEqual(await loc('.version p').allTextContents(), [row.note, older.note]);
  assert.equal(await loc('.version b').count(), 0);
  await loc('.version').last().getByText('Open this version').click();
  assert.equal(design().pick.color, 'sage');
  assert.equal(await tag.innerText(), 'Aaron will price this');

  const calls = [service.posts.length, service.polls, service.images.length];
  await page.goto(origin + '/email.html' + hash);
  await page.waitForSelector('html[data-ready="1"]');
  assert.ok((await send.getAttribute('href')).startsWith('mailto:studio@example.com?'));
  await send.click();
  await page.clock.fastForward(310000);
  assert.deepEqual([service.posts.length, service.polls, service.images.length], calls);
  assert.deepEqual(errors, []);
  await page.close();
  console.log(`${viewport.width}x${viewport.height}: send, retry, double tap, polling, photos, dialog, version, undo, pricing and email-only build passed`);
}

try {
  await check({ width: 1440, height: 900 });
  await check({ width: 390, height: 844 });
} finally {
  await browser.close();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
