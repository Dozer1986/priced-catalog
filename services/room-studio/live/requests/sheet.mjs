import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { normalize, build, price } from '../model.js';

const eq = (p, q) => p[0] === q[0] && p[1] === q[1] && p[2] === q[2];
const inches = n => Math.round(n * 4) / 4 + '″';
export function spot(s, a) {
  const wall = s.plane === 'wall';
  const loc = eq(s.u, [1, 0, 0]) && eq(s.v, wall ? [0, 0, 1] : [0, 1, 0])
    ? inches(a.u) + ' from left, ' + (wall ? inches(s.origin[2] + a.v) + ' up from floor' : inches(s.origin[1] + a.v) + ' from back')
    : (([x, y, z]) => inches(x) + ' from the left wall, ' + inches(y) + ' from the back wall, ' + inches(z) + ' up from floor')(
      [0, 1, 2].map(i => s.origin[i] + a.u * s.u[i] + a.v * s.v[i]));
  return s.label + ', ' + loc + (a.rot ? ', turned ' + a.rot + '°' : '');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
const names = ['room','prices','state','photos','who','out'];
const { values: args } = parseArgs({ options: Object.fromEntries(names.map(n => [n, {type:'string'}])) });
if (!names.every(n => args[n])) throw Error('Supply --room --prices --state --photos --who --out');
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const room = (await import(pathToFileURL(resolve(args.room)))).default;
const book = read(args.prices);
const who = read(args.who);
if (![who.name, who.address, who.company].every(x => typeof x === 'string' && x.trim())) throw Error('Missing signing details');

function parseState(text) {
  if (text.trim().startsWith('{')) return JSON.parse(text);
  if (existsSync(text)) return read(text);
  const code = text.split('#d=').at(-1).replace(/^d=/,'');
  if (!/^[\w-]+$/.test(code)) throw Error('Bad link');
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(code,'base64url')));
}

const input = parseState(args.state);
const raw = input.state || input;
if (raw.v !== 1 || (input.status && input.status !== 'ready')) throw Error('Select a finished request');
const state = normalize(room, { ...raw, extra: input.extra ?? raw.extra });
if ((raw.extra || input.extra) && !state.extra) throw Error('Invalid changes');
const scene = build(room, state);
if (scene.problems.length) throw Error('Resolve the room checks before signing');
const invoice = price(room, book, state);
const pins = state.pins.filter(p => p.text.trim());
const amounts = input.prices ?? book.wishes ?? {};
if (pins.some(p => !Number.isFinite(amounts[p.n]) || amounts[p.n] < 0)) throw Error('Every wish needs a price');
if (invoice.open.length) throw Error('Finish pricing the room before signing');

const escape = x => String(x).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const dollars = new Intl.NumberFormat('en-US', { style:'currency', currency:'USD' });
const sections = new Map((room.areas || []).map(a => [a.id,{ label:a.label, rows:[], sum:0 }]));
function section(id) {
  if (!sections.has(id)) sections.set(id,{label:id || 'Room',rows:[],sum:0});
  return sections.get(id);
}
for (const line of invoice.lines) section(line.area).sum += line.sum;
for (const option of room.options) {
  if (option.viewOnly || (option.when && !option.when(scene.pick))) continue;
  const v = scene.pick[option.id];
  const label = option.choices?.find(c => c.id === v)?.label ?? (typeof v === 'boolean' ? (v ? 'Yes' : 'No') : v);
  section(option.area).rows.push([option.label,label]);
}
const surfaces = new Map(room.surfaces(scene.pick).map(s => [s.id,s]));
for (const item of room.items(scene.pick)) {
  const a = scene.at[item.id];
  if (!a) continue;
  section(item.area).rows.push([item.label, spot(surfaces.get(a.on), a)]);
}
const row = ([label,value]) => '<div><span>'+escape(label)+'</span><strong>'+escape(value)+'</strong></div>';
const areas = [...sections.values()].filter(a => a.rows.length || a.sum).map(a =>
  '<section><h2>'+escape(a.label)+(a.sum ? '<b>'+dollars.format(a.sum)+'</b>' : '')+'</h2>'+a.rows.map(row).join('')+'</section>');
const wishes = pins.map(p => row(['Pin '+p.n+' · '+p.text, dollars.format(amounts[p.n])]));
const total = pins.reduce((sum,p) => sum+amounts[p.n], invoice.total);
const photos = args.photos.split(',').map(path => '<img src="data:image/jpeg;base64,'+readFileSync(path).toString('base64')+'">');

const { chromium } = await import('playwright');
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><meta charset="utf-8">
    <style>
      @page {size: letter; margin: .55in}
      body {font: 10.5pt/1.35 sans-serif; color: #172e32; overflow-wrap: anywhere}
      header,div,h2,footer {display:flex; justify-content:space-between; gap:18pt}
      header {border-top: 4pt solid #17534d; padding:12pt 0; white-space:pre-line}
      h1 {font: bold 22pt Georgia; margin:10pt 0}
      h2 {font-size:13pt; border-bottom:1pt solid #9bb2ad; padding-bottom:4pt; break-after:avoid}
      img {width:100%; max-height:3in; object-fit:contain; break-inside:avoid}
      section,article,div {break-inside:avoid}
      div {padding:2pt 0}
      strong {text-align:right; flex-shrink:0; max-width:55%}
      footer {margin-top:36pt}
      footer span {width:65%; border-top:1px solid}
      footer span+span {width:25%}
    </style>
    <header><strong>${escape(who.company)}</strong><span>${escape(who.name)}<br>${escape(who.address)}</span></header>
    <h1>${escape(room.title)} · Your choices</h1>${photos.join('')}${areas.join('')}
    ${pins.length ? '<h2>Special wishes</h2>'+wishes.join('') : ''}
    <article><h2>Total <b>${dollars.format(total)}</b></h2>
    ${Object.keys(scene.at).length ? '<p>Places are measured to the middle of each item.</p>' : ''}
    ${(room.notes?.(scene.pick) || []).map(n => '<p>'+escape(n)+'</p>').join('')}
    <p>What you see is what we build. We price changes again after you sign.</p>
    <footer><span>Signature</span><span>Date</span></footer></article>`);
  await page.evaluate(() => Promise.all([...document.images].map(img => img.decode())));
  await page.pdf({ path:args.out, format:'Letter', printBackground:true });
} finally {
  await browser.close();
}
}
