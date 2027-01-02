import room from '@live/room';
import * as model from '@live/model';
import materials from '@live/materials';
import { prices, toRecipients, postEnabled, stillDataUri } from '@live/config';
import { createView } from './view.js';

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const clone = (o) => JSON.parse(JSON.stringify(o));
const calmMotion = matchMedia('(prefers-reduced-motion: reduce)');
const storageKey = `room-studio-live:${room.id || 'room'}`;
const hintKey = `${storageKey}:hint`;
const SVGNS = 'http://www.w3.org/2000/svg';

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function icon(name, cls = 'ic') {
  const s = document.createElementNS(SVGNS, 'svg');
  s.setAttribute('class', cls);
  s.setAttribute('aria-hidden', 'true');
  const u = document.createElementNS(SVGNS, 'use');
  u.setAttribute('href', `#i-${name}`);
  s.appendChild(u);
  return s;
}

function money(n) {
  if (postEnabled && !Number.isInteger(n)) {
    return n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  }
  return (n < 0 ? '-$' : '$') + Math.abs(Math.round(n)).toLocaleString('en-US');
}
const signed = (n) => (n < 0 ? '- ' : '+ ') + money(Math.abs(n));

const settledPick = (pick = state.pick) => model.settle(room, pick || {});

function settledFix(rawPick) {
  const base = settledPick(rawPick);
  if (!room.fix) return { pick: base, notes: [] };
  const r = room.fix({ ...base });
  return { pick: settledPick(r?.pick || base), notes: r?.notes || [] };
}

const placeFn = (pick, at, itemId, want) => model.place(room, settledPick(pick), at, itemId, want);

function loadInitialState() {
  const hash = location.hash || '';
  if (hash.startsWith('#d=')) {
    const decoded = model.decode(hash.slice(3));
    if (decoded) return model.normalize(room, decoded);
  }
  try {
    const raw = localStorage.getItem(storageKey);
    if (raw) return model.normalize(room, JSON.parse(raw));
  } catch {
    // Storage may be blocked.
  }
  return model.normalize(room, { v: 1, pick: {}, at: {}, pins: [] });
}

let state = loadInitialState();
let currentAt = {};
let currentScene = null;
let undoStack = [];
let redoStack = [];
let activeFixNotes = [];
let arrangeMode = false;
let selectedItemId = null;
let pinMode = false;
let comparePct = 50;
let shownTotal = null;
let totalAnimId = 0;
let view = null;
let openAreaId = null;
let litAreaId = null;
let prevSigs = null;

// ---------------------------------------------------------------- areas: a place in the room and a section of choices
const areaOfOpt = (opt) => opt.area || 'Options';
const areas = (() => {
  const list = (room.areas?.length ? room.areas : []).map((a) => ({ ...a }));
  for (const opt of room.options || []) {
    const id = areaOfOpt(opt);
    if (!list.some((a) => a.id === id)) list.push({ id, label: id, blurb: '' });
  }
  return list.map((a, i) => ({ ...a, n: i + 1 }));
})();
const areaById = (id) => areas.find((a) => a.id === id);
const startArea = areaById(room.walk?.start) || areas[0];
const spotOf = (a) => (a && a.at ? { at: a.at, look: a.look, eye: a.eye } : null);
const visibleAreas = (fullPick) => areas.filter((a) => !a.when || a.when(fullPick));
const optsOf = (a, fullPick) => (room.options || []).filter((o) => areaOfOpt(o) === a.id && (!o.when || o.when(fullPick)));
const alsoOf = (a, fullPick) => (a.also || []).map((id) => (room.options || []).find((o) => o.id === id)).filter((o) => o && (!o.when || o.when(fullPick)));

$('headTitle').textContent = room.title || 'Room Preview';
document.title = room.title ? `${room.title} - Room Studio` : 'Room Studio';

// ---------------------------------------------------------------- the 3D view
function showStill(stillImg, stillFallback) {
  document.documentElement.classList.add('no-gl');
  if (stillDataUri) {
    stillImg.src = stillDataUri;
    stillImg.alt = `${room.title || 'Room'} preview`;
  } else {
    stillImg.hidden = true;
    stillFallback.hidden = false;
  }
}

function initView() {
  const canvas = $('sceneCanvas');
  let hasGl = false;
  try {
    const probe = document.createElement('canvas');
    hasGl = Boolean(probe.getContext('webgl2') || probe.getContext('webgl'));
  } catch {
    hasGl = false;
  }
  if (!hasGl) {
    showStill($('stillImg'), $('stillFallback'));
    return null;
  }
  try {
    return createView({
      canvas,
      materials,
      room,
      calmMotion,
      placeFn: (itemId, want) => placeFn(state.pick, currentAt, itemId, want),
      onOpenToggle: () => syncOpenDoorsBtn(),
      onSelectMovable(itemId, enteredArrange) {
        if (enteredArrange) arrangeMode = true;
        selectedItemId = itemId;
        syncArrangeUi();
      },
      onMoveMovable(itemId, placed) {
        currentAt[itemId] = placed;
        syncArrangeUi();
      },
      onMoveCommit(itemId, placed) {
        const next = clone(state);
        next.at[itemId] = placed;
        if (view) {
          for (const up of view.getPinPositions()) {
            const pObj = next.pins.find((p) => p.n === up.n);
            if (pObj) pObj.p = up.p;
          }
        }
        applyState(next, { pushUndo: true, rebuildScene: true });
      },
      onPinPlace({ thing, p }) {
        pinMode = false;
        syncPinModeUi();
        const next = clone(state);
        if (next.pins.length >= 20) return;
        next.pins.push({ n: model.nextPin(next.pins, next.pins.length + 1), thing: thing || '', p, text: '' });
        applyState(next, { pushUndo: true });
        const inputs = $('pinsList').querySelectorAll('textarea');
        inputs[inputs.length - 1]?.focus();
      },
      onPinsProject: renderPinDots,
      onEye: updatePlanEye,
      onMarks: layoutMarks,
      onInteract: dismissHint,
    });
  } catch (err) {
    console.warn('3D view failed', err);
    showStill($('stillImg'), $('stillFallback'));
    return null;
  }
}

// ---------------------------------------------------------------- price
// A submitted design and the version with its finished patch both belong to the request.
let requestsByState = new Map();
let selectedRequestId = null;

function getPriceInfo(targetState = state) {
  const res = model.price(room, prices, targetState);
  const pinPrices = {};
  if (postEnabled && targetState.pins.length) {
    const row = requestsByState.get(JSON.stringify(targetState));
    for (const pin of targetState.pins) {
      if (!pin.text.trim()) continue;
      const amount = row?.prices?.[pin.n] ?? null;
      res.lines.push({ id: 'pin-' + pin.n, label: `Request ${pin.n}`, area: '', qty: 1, amount, sum: amount });
      if (amount !== null) {
        pinPrices[pin.n] = amount;
        res.total += amount;
      } else res.open.push('pin-' + pin.n);
    }
  }
  return { ...res, pinPrices, unpriced: res.open.length > 0, allUnpriced: res.lines.length > 0 && res.open.length === res.lines.length };
}

const formatTotalLabel = (pi) => (pi.allUnpriced ? 'Price to come' : money(pi.total));

function formatOptionValue(opt, pick) {
  const v = pick[opt.id];
  if (opt.type === 'choice') return (opt.choices || []).find((c) => c.id === v)?.label || String(v ?? '');
  if (opt.type === 'width') return `${v}"`;
  if (opt.type === 'count') return String(v);
  if (opt.type === 'toggle') return v ? 'Yes' : 'No';
  return String(v ?? '');
}

function buildSendData(targetState) {
  const fullPick = settledPick(targetState.pick);
  const priceInfo = getPriceInfo(targetState);
  const encoded = model.encode(targetState);
  const url = `${location.origin}${location.pathname}${location.search}#d=${encoded}`;
  const totalStr = formatTotalLabel(priceInfo);
  const subject = `${room.title || 'Room'} - ${totalStr}`;

  const pickLines = [];
  for (const opt of room.options || []) {
    if (opt.when && !opt.when(fullPick)) continue;
    pickLines.push(`- ${opt.label}: ${formatOptionValue(opt, fullPick)}`);
  }
  const pinLines = (targetState.pins || []).map((p) => {
    const thingLbl = p.thing ? ` (${p.thing})` : '';
    return `- Pin #${p.n}${thingLbl}: ${(p.text || '').trim() || 'No note yet'}`;
  });

  const extra = priceInfo.unpriced && !priceInfo.allUnpriced ? ' (plus items Aaron will price)' : '';
  const footer = `\nTotal: ${totalStr}${extra}\n\nLink:\n${url}`;
  const header = `Hi Aaron,\n\nHere is the ${room.title || 'room'} I put together:\n\n`;

  const allItems = [...pickLines, ...(pinLines.length ? ['Special requests:', ...pinLines] : [])];
  let chosen = [...allItems];
  let body = `${header}${chosen.join('\n')}${footer}`;
  // Keep body strictly under 1,800 characters; shorten the list, never the link.
  while (body.length > 1800 && chosen.length > 0) {
    chosen.pop();
    const omitted = allItems.length - chosen.length;
    const listText = chosen.length ? `${chosen.join('\n')}\n(+ ${omitted} more picks in link)` : `(+ ${omitted} picks in link)`;
    body = `${header}${listText}${footer}`;
  }
  if (body.length > 1800) body = `${header}See my picks in the link below:${footer}`.slice(0, 1799);

  const recipients = (toRecipients || []).map((s) => encodeURIComponent(s.trim()).replace(/%40/gi, '@')).filter(Boolean).join(',');
  return {
    mailtoUrl: `mailto:${recipients}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`,
    shareUrl: url,
    payload: { state: targetState, total: priceInfo.allUnpriced ? null : priceInfo.total, link: url },
  };
}

// ---------------------------------------------------------------- sent versions
let requests = [];
let pollTimer;
let pollController;

function pictureButton(suffix, index) {
  const button = el('button');
  const img = el('img');
  img.loading = 'lazy';
  img.alt = `Enlarge picture ${index + 1}`;
  img.src = '/photo/' + suffix;
  button.append(img);
  button.onclick = () => {
    const dialog = $('photoView');
    dialog.querySelector('img').src = img.src;
    dialog.showModal();
  };
  return button;
}

function showRequests(rows) {
  const cards = [];
  const matches = new Map();
  for (const row of rows) {
    const submitted = model.normalize(room, row.state);
    const version = model.normalize(room, { ...row.state, extra: row.extra ?? row.state.extra });
    for (const design of [submitted, version]) {
      const key = JSON.stringify(design);
      if (!matches.has(key) || row.id === selectedRequestId) matches.set(key, row);
    }

    const card = el('article', 'card version');
    const date = new Date(row.created * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    const head = el('div', 'version-head');
    head.append(el('span', '', date), el('span', '', row.total == null ? 'Price to come' : 'Sent at ' + money(row.total)));
    card.append(head, el('p', '', row.note));
    if (row.photos?.length) {
      const photos = el('div', 'photos');
      photos.append(...row.photos.slice(0, 3).map(pictureButton));
      card.append(photos);
    }
    const open = el('button', 'small-action', 'Open this version');
    open.onclick = () => {
      selectedRequestId = row.id;
      matches.set(JSON.stringify(version), row);
      applyState(version, { pushUndo: true });
    };
    card.append(open);
    cards.push(card);
  }
  requests = rows;
  requestsByState = matches;
  $('picturesList').replaceChildren(...cards);
  $('picturesSection').hidden = !rows.length;
  refreshPrices();
}

function schedulePoll() {
  clearTimeout(pollTimer);
  const active = requests.some(row => row.status === 'new' || row.status === 'working');
  pollTimer = setTimeout(pollRequests, active && !document.hidden ? 20000 : 300000);
}

async function pollRequests() {
  clearTimeout(pollTimer);
  pollController?.abort();
  const controller = new AbortController();
  pollController = controller;
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch('/requests', { signal: controller.signal });
    if (!response.ok) return;
    const rows = await response.json();
    if (!controller.signal.aborted && JSON.stringify(rows) !== JSON.stringify(requests)) showRequests(rows);
  } catch {
    // Keep the last pictures and prices until the next poll.
  } finally {
    clearTimeout(timer);
    if (pollController === controller) schedulePoll();
  }
}

async function submit() {
  const send = $('sendBtn');
  if (send.disabled) return;
  const { mailtoUrl, payload } = buildSendData(model.normalize(room, state));
  const email = $('emailRequest');
  const status = $('sendStatus');
  send.disabled = true;
  send.querySelector('span').textContent = 'Sending…';
  $('sendResult').hidden = true;
  email.href = mailtoUrl;
  try {
    const response = await fetch('/request', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw Error();
    const { id } = await response.json();
    if (!id) throw Error();
    selectedRequestId = id;
    status.textContent = 'Sent. Your pictures take about 5 minutes.';
    email.textContent = 'Also email it to us';
    // Keep the receipt visible even if the first refresh fails.
    if (!requests.some(row => row.id === id)) {
      showRequests([{ ...payload, id, created: Date.now() / 1000, status: 'new', note: 'We got your request.' }, ...requests]);
    }
    pollRequests();
  } catch {
    status.textContent = 'We could not confirm your request. We kept your picks. Try again or email them to us.';
    email.textContent = 'Email it to us';
  }
  $('sendResult').hidden = false;
  $('sendResult').scrollIntoView({ block: 'start' });
  send.querySelector('span').textContent = 'Send';
  // Cover the second tap even when the server replies immediately.
  setTimeout(() => { send.disabled = false; }, 600);
}

function updateTotalUi(priceInfo) {
  const outMain = $('totalValue');
  const outInline = $('totalValueInline');
  const noteEl = $('totalNote');

  if (priceInfo.allUnpriced) {
    ++totalAnimId;
    shownTotal = null;
    outMain.textContent = 'Price to come';
    outInline.textContent = 'Price to come';
    outMain.classList.add('is-tbd');
    noteEl.textContent = '';
    return;
  }
  outMain.classList.remove('is-tbd');
  const target = priceInfo.total;
  noteEl.textContent = priceInfo.unpriced ? 'Plus items Aaron will price.' : '';

  if (shownTotal === null || calmMotion.matches || (postEnabled && !Number.isInteger(target))) {
    ++totalAnimId;
    shownTotal = target;
    outMain.textContent = outInline.textContent = money(target);
    return;
  }
  const start = shownTotal;
  const id = ++totalAnimId;
  const t0 = performance.now();
  function step(now) {
    if (id !== totalAnimId) return;
    const p = Math.min(1, Math.max(0, (now - t0) / 260));
    const cur = Math.round(start + (target - start) * (1 - (1 - p) ** 3));
    shownTotal = cur;
    outMain.textContent = outInline.textContent = money(cur);
    if (p < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

// What a choice does to the total, worked out with price() on the state with that choice. Debounced.
let deltaTargets = [];
let deltaTimer = 0;

function deltaText(base, next) {
  const d = next.total - base.total;
  if (d === 0) return next.open.length > base.open.length ? 'price to come' : 'same price';
  return signed(d);
}

function computeDeltas() {
  deltaTimer = 0;
  // Without Aaron's prices for wishes: they belong to one request, not to a choice.
  const base = model.price(room, prices, state);
  for (const t of deltaTargets) {
    if (!t.el.isConnected || t.skip?.()) continue;
    const v = t.value(state.pick), next = { ...clone(state), pick: model.choose(room, state.pick, t.id, v) };
    t.el.textContent = model.refused(room, state.pick, t.id, v) ? 'not with these picks' : t.prefix + deltaText(base, model.price(room, prices, next));
  }
}

function scheduleDeltas() {
  clearTimeout(deltaTimer);
  deltaTimer = setTimeout(computeDeltas, 140);
}

// ---------------------------------------------------------------- "Start with" tiles
function renderLooks() {
  const looks = room.looks || [];
  const sec = $('looksSection');
  const row = $('looksRow');
  if (!looks.length) { sec.hidden = true; return; }
  sec.hidden = false;
  row.textContent = '';
  const spot = spotOf(startArea);
  const norms = looks.map((lk) => model.normalize(room, { v: 1, pick: lk.pick || {}, at: {}, pins: [] }));
  const labels = norms.map((n) => formatTotalLabel(getPriceInfo(n)));
  // The same price on every tile reads like a mistake: say once why it is the same.
  const oneNote = room.looksNote && new Set(labels).size === 1;
  $('looksNote').hidden = !oneNote;
  $('looksNote').textContent = oneNote ? room.looksNote : '';

  looks.forEach((lk, idx) => {
    const btn = el('button', 'look-tile');
    btn.type = 'button';
    btn.dataset.lookId = lk.id || String(idx);
    const img = el('img', 'look-thumb');
    img.alt = '';
    img.hidden = true;
    const name = el('span', 'look-name', lk.label);
    const lkNorm = norms[idx];
    btn.append(img, name);
    if (!oneNote) btn.append(el('span', 'look-price', labels[idx]));
    btn.addEventListener('click', () => {
      const next = clone(state);
      next.pick = { ...lk.pick };
      applyState(next, { pushUndo: true });
    });
    row.appendChild(btn);
    if (view && spot) {
      try {
        const dataUrl = view.renderThumbnail(model.build(room, lkNorm), spot, 320, 200);
        if (dataUrl) { img.src = dataUrl; img.hidden = false; }
      } catch {
        // The tile works without its picture.
      }
    }
  });
}

function syncLookButtons(fullPick = settledPick()) {
  const looks = room.looks || [];
  [...$('looksRow').children].forEach((btn, idx) => {
    const lk = looks[idx];
    if (!lk) return;
    const lkFull = settledFix(lk.pick || {}).pick;
    const match = (room.options || []).every((opt) => {
      const vNow = !opt.when || opt.when(fullPick);
      const vLk = !opt.when || opt.when(lkFull);
      if (!vNow && !vLk) return true;
      return vNow === vLk && fullPick[opt.id] === lkFull[opt.id];
    });
    btn.setAttribute('aria-pressed', match ? 'true' : 'false');
  });
}

// ---------------------------------------------------------------- chips of color and wood
const COLOR_WORDS = { white: '#f1efe9', gray: '#b9bcbe', grey: '#b9bcbe', sage: '#8a9a86', navy: '#2f3e57', greige: '#b8ad9d', black: '#1c1c1c', dark: '#3b3a37', cream: '#efe6d2', blue: '#5d7fa3', green: '#5f7d57', red: '#9a4a3f' };
const CHIP_ALIAS = { painted: 'paint', asis: 'wall' };

function swatchFor(ch) {
  if (ch.swatch) return materials[ch.swatch] ? chipOfMaterial(ch.swatch) : { color: ch.swatch, wood: false };
  const id = String(ch.id).toLowerCase();
  const direct = CHIP_ALIAS[id] || id;
  if (COLOR_WORDS[id]) return { color: COLOR_WORDS[id], wood: false };
  if (materials[direct]) return chipOfMaterial(direct);
  const word = id.split(/[-_ ]/).find((w) => COLOR_WORDS[w] || materials[w]);
  if (word) return COLOR_WORDS[word] ? { color: COLOR_WORDS[word], wood: false } : chipOfMaterial(word);
  return null;
}

function chipOfMaterial(name) {
  const m = materials[name];
  return { color: m.color, wood: m.grain === 'wood' };
}

// ---------------------------------------------------------------- the sections
let controls = [];
let areaSig = '';

function optionEl(opt, fullPick) {
  if (opt.type === 'choice') {
    const fs = el('fieldset', 'opt');
    fs.dataset.opt = opt.id;
    fs.appendChild(el('legend', 'opt-label', opt.label));
    if (opt.help) fs.appendChild(el('p', 'opt-help', opt.help));
    const chips = (opt.choices || []).map(swatchFor);
    const asChips = chips.length > 1 && chips.every(Boolean);
    const grid = el('div', asChips ? 'choice-grid chips' : 'choice-grid');
    const inputs = [];
    (opt.choices || []).forEach((ch, i) => {
      const lbl = el('label', 'choice-tile');
      lbl.dataset.choice = ch.id;
      const inp = document.createElement('input');
      inp.type = 'radio';
      inp.name = `opt_${opt.id}`;
      inp.value = ch.id;
      inp.dataset.key = `${opt.id}:${ch.id}`;
      inp.addEventListener('change', () => {
        if (!inp.checked) return;
        const next = clone(state);
        next.pick = model.choose(room, next.pick, opt.id, ch.id);
        applyState(next, { pushUndo: true, flash: true, turn: !opt.viewOnly });
      });
      lbl.appendChild(inp);
      if (asChips) {
        const sw = el('span', chips[i].wood ? 'swatch wood' : 'swatch');
        sw.style.setProperty('--chip', chips[i].color);
        sw.setAttribute('aria-hidden', 'true');
        lbl.appendChild(sw);
      } else {
        lbl.appendChild(el('span', 'choice-dot')).setAttribute('aria-hidden', 'true');
      }
      const main = el('span', 'choice-main', ch.label);
      lbl.appendChild(main);
      if (ch.help) lbl.appendChild(el('span', 'choice-help', ch.help));
      if (!opt.viewOnly) {
        const d = el('span', 'choice-price', '');
        lbl.appendChild(d);
        deltaTargets.push({ el: d, prefix: '', id: opt.id, value: () => ch.id });
      }
      inputs.push([inp, ch]);
      grid.appendChild(lbl);
    });
    fs.appendChild(grid);
    controls.push((fp) => inputs.forEach(([inp, ch]) => { inp.checked = fp[opt.id] === ch.id; }));
    return fs;
  }

  if (opt.type === 'count' || opt.type === 'width') {
    const card = el('div', 'stepper-card opt');
    card.dataset.opt = opt.id;
    const info = el('div', 'stepper-info');
    info.appendChild(el('div', 'opt-label', opt.label));
    if (opt.help) info.appendChild(el('p', 'opt-help', opt.help));
    const note = opt.viewOnly ? null : el('p', 'step-note', '');
    if (note) info.appendChild(note);
    const step = opt.step || 1;
    const unit = opt.type === 'width' ? '"' : '';
    const mk = (sign, name) => {
      const b = el('button', 'step-btn');
      b.type = 'button';
      b.dataset.key = `${opt.id}:${name}`;
      b.setAttribute('aria-label', `${sign > 0 ? 'More' : 'Less'}: ${opt.label}`);
      b.appendChild(icon(sign > 0 ? 'plus' : 'minus'));
      b.addEventListener('click', () => {
        const cur = Number(settledPick()[opt.id] ?? opt.default);
        const next = clone(state);
        next.pick = model.choose(room, next.pick, opt.id, clamp(cur + sign * step, opt.min, opt.max));
        applyState(next, { pushUndo: true, flash: true, turn: !opt.viewOnly });
      });
      return b;
    };
    const dec = mk(-1, 'dec'), inc = mk(1, 'inc');
    const valEl = el('span', 'step-val', '');
    valEl.setAttribute('aria-live', 'polite');
    const ctrls = el('div', 'stepper-ctrls');
    ctrls.append(dec, valEl, inc);
    card.append(info, ctrls);
    if (note) deltaTargets.push({ el: note, prefix: 'One step more: ', skip: () => Number(settledPick()[opt.id]) >= opt.max, id: opt.id, value: (p) => clamp(Number(settledPick(p)[opt.id]) + step, opt.min, opt.max) });
    controls.push((fp) => {
      const v = Number(fp[opt.id] ?? opt.default);
      valEl.textContent = `${v}${unit}`;
      dec.disabled = v <= opt.min;
      inc.disabled = v >= opt.max;
      card.classList.toggle('at-min', v <= opt.min);
      card.classList.toggle('at-max', v >= opt.max);
      if (note) {
        if (v >= opt.max) note.textContent = 'This is the most.';
        else if (!note.textContent || note.textContent === 'This is the most.') note.textContent = '';
      }
    });
    return card;
  }

  const lbl = el('label', 'toggle-tile opt');
  lbl.dataset.opt = opt.id;
  const inp = document.createElement('input');
  inp.type = 'checkbox';
  inp.dataset.key = `${opt.id}:on`;
  inp.addEventListener('change', () => {
    const next = clone(state);
    next.pick = model.choose(room, next.pick, opt.id, inp.checked);
    applyState(next, { pushUndo: true, flash: true, turn: !opt.viewOnly });
  });
  const txt = el('span', 'toggle-text');
  txt.appendChild(el('b', '', opt.label));
  if (opt.help) txt.appendChild(el('span', 'toggle-help', opt.help));
  const pill = el('span', 'toggle-pill');
  pill.setAttribute('aria-hidden', 'true');
  lbl.append(inp, txt, pill);
  if (!opt.viewOnly) {
    const d = el('span', 'choice-price', '');
    txt.appendChild(d);
    deltaTargets.push({ el: d, prefix: '', id: opt.id, value: (p) => !settledPick(p)[opt.id] });
  }
  controls.push((fp) => { inp.checked = Boolean(fp[opt.id]); });
  return lbl;
}

function buildAreas(fullPick) {
  const root = $('optionsRoot');
  const focusKey = document.activeElement?.dataset?.key;
  // Emptying the list would clamp the scroll position, so keep it.
  const scroller = $('panelScroll');
  const keepTop = scroller.scrollTop;
  root.textContent = '';
  controls = [];
  deltaTargets = [];
  const vis = visibleAreas(fullPick);

  vis.forEach((a, idx) => {
    const sec = el('section', 'area card');
    sec.dataset.area = a.id;
    sec.id = `area-${a.n}`;
    if (a.id === openAreaId) sec.classList.add('open');

    const head = el('button', 'area-head');
    head.type = 'button';
    head.setAttribute('aria-controls', `area-body-${a.n}`);
    const num = el('span', 'num', String(a.n));
    const text = el('span', 'area-text');
    text.append(el('span', 'area-name', a.label), el('span', 'area-sum', ''));
    head.append(num, text, el('span', 'area-cost', ''), icon('chevron', 'ic chev'));
    head.addEventListener('click', () => {
      if (openAreaId === a.id) { openAreaId = null; syncOpenAreas(); } else pickArea(a.id);
    });

    const body = el('div', 'area-body');
    body.id = `area-body-${a.n}`;
    const inner = el('div', 'area-inner');
    if (a.blurb) inner.appendChild(el('p', 'area-blurb', a.blurb));
    if (a.key) {
      const key = el('ul', 'color-key');
      for (const k of a.key) {
        const dot = el('span', 'color-dot'), li = el('li');
        dot.style.background = k.color;
        li.append(dot, k.label);
        key.appendChild(li);
      }
      inner.appendChild(key);
    }
    const opts = [...alsoOf(a, fullPick), ...optsOf(a, fullPick)];
    let lastGroup;
    for (const opt of opts) {
      // a subheading that only repeats the option name is left out
      if (opt.group && opt.group !== lastGroup && opt.group.toLowerCase() !== opt.label.toLowerCase()) inner.appendChild(el('h3', 'group-h', opt.group));
      if (!opt.group && lastGroup) inner.appendChild(el('div', 'group-gap'));
      lastGroup = opt.group;
      inner.appendChild(optionEl(opt, fullPick));
    }
    if (!opts.length) {
      const hasItems = (room.items ? room.items(fullPick) : []).some((it) => it.area === a.id);
      inner.appendChild(el('p', 'empty', hasItems ? 'Nothing to pick here. Tap Move things in the room, then drag them where you want them.' : 'Nothing to pick here with your other choices.'));
    }

    const nextArea = vis[idx + 1];
    const nextBtn = el('button', 'next-btn');
    nextBtn.type = 'button';
    nextBtn.appendChild(el('span', '', nextArea ? `Next: ${nextArea.label}` : 'Next: your requests and the price'));
    nextBtn.appendChild(icon('next'));
    nextBtn.addEventListener('click', () => {
      if (nextArea) pickArea(nextArea.id);
      else { openAreaId = null; syncOpenAreas(); $('pinsSection').scrollIntoView({ behavior: calmMotion.matches ? 'auto' : 'smooth', block: 'start' }); }
    });
    inner.appendChild(nextBtn);

    body.appendChild(inner);
    sec.append(head, body);
    root.appendChild(sec);
  });

  if (focusKey) {
    const findKey = (scope) => scope && [...scope.querySelectorAll('[data-key]')].find((n) => n.dataset.key === focusKey);
    (findKey(root.querySelector(':scope > .area.open')) || findKey(root))?.focus({ preventScroll: true });
  }
  buildChipsAndMarks(vis);
  scroller.scrollTop = keepTop;
}

function areaSummary(a, fullPick) {
  if (typeof a.summary === 'function') return a.summary(fullPick);
  const parts = [];
  for (const opt of optsOf(a, fullPick)) {
    const v = fullPick[opt.id];
    if (opt.type === 'choice') parts.push((opt.choices || []).find((c) => c.id === v)?.label);
    else if (opt.type === 'count') parts.push(`${opt.label} ${v}`);
    else if (opt.type === 'width') parts.push(`${opt.label} ${v}"`);
    else if (v) parts.push(opt.label);
  }
  return parts.filter(Boolean).join(', ');
}

function subtotals(priceInfo) {
  const out = new Map();
  for (const l of priceInfo.lines) {
    const k = l.area ?? '';
    const s = out.get(k) || { sum: 0, open: 0, n: 0 };
    s.n++;
    if (l.sum === null || l.sum === undefined) s.open++;
    else s.sum += l.sum;
    out.set(k, s);
  }
  return out;
}

function costText(s, none = 'included') {
  if (!s || !s.n) return none;
  if (s.sum === 0) return s.open ? 'Aaron will price' : 'included';
  return signed(s.sum) + (s.open ? ' and more' : '');
}

function syncAreas(fullPick, priceInfo) {
  const subs = subtotals(priceInfo);
  for (const sec of $('optionsRoot').children) {
    const a = areaById(sec.dataset.area);
    sec.querySelector('.area-sum').textContent = areaSummary(a, fullPick) || 'Nothing picked';
    sec.querySelector('.area-cost').textContent = costText(subs.get(a.id), a.none);
  }
  controls.forEach((c) => c(fullPick));
  syncOpenAreas();
}

function syncOpenAreas() {
  for (const sec of $('optionsRoot').children) {
    const on = sec.dataset.area === openAreaId;
    sec.classList.toggle('open', on);
    sec.querySelector('.area-head').setAttribute('aria-expanded', on ? 'true' : 'false');
  }
  for (const c of $('areaChips').children) c.setAttribute('aria-pressed', c.dataset.area === openAreaId ? 'true' : 'false');
  for (const m of $('marksLayer').children) m.classList.toggle('current', m.dataset.area === openAreaId);
  const chip = [...$('areaChips').children].find((c) => c.dataset.area === openAreaId);
  chip?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: calmMotion.matches ? 'auto' : 'smooth' });
}

function renderAreas(fullPick, priceInfo) {
  const sig = JSON.stringify(visibleAreas(fullPick).map((a) => [a.id, alsoOf(a, fullPick).map((o) => o.id), optsOf(a, fullPick).map((o) => o.id)]));
  if (sig !== areaSig) { areaSig = sig; buildAreas(fullPick); }
  syncAreas(fullPick, priceInfo);
}

// ---------------------------------------------------------------- picking an area: walk there, open it, outline its things
function areaThingIds(a) {
  if (typeof a.things !== 'function' || !currentScene) return [];
  try {
    return currentScene.things.filter((t) => a.things(t)).map((t) => t.id);
  } catch {
    return [];
  }
}

function pickArea(id, { scroll = true } = {}) {
  const a = areaById(id);
  if (!a) return;
  dismissHint();
  openAreaId = id;
  syncOpenAreas();
  const sec = [...$('optionsRoot').children].find((s) => s.dataset.area === id);
  // after the old card has folded, so the new head lands at the top; not if it was folded again meanwhile
  if (scroll && sec) setTimeout(() => { if (openAreaId === id) sec.scrollIntoView({ behavior: calmMotion.matches ? 'auto' : 'smooth', block: 'start' }); }, 260);
  if (view) {
    const spot = spotOf(a);
    if (spot) view.goTo(spot);
    setTimeout(() => view?.flash(areaThingIds(a), { kind: 'area' }), calmMotion.matches ? 0 : 320);
  }
}

// ---------------------------------------------------------------- chips (phone) and numbered markers in the room
function buildChipsAndMarks(vis) {
  const chips = $('areaChips');
  const layer = $('marksLayer');
  chips.textContent = '';
  layer.textContent = '';
  for (const a of vis) {
    const chip = el('button', 'chip');
    chip.type = 'button';
    chip.dataset.area = a.id;
    chip.append(el('span', 'num', String(a.n)), el('span', 'chip-name', a.label));
    chip.addEventListener('click', () => pickArea(a.id));
    chips.appendChild(chip);

    const m = el('button', 'mark');
    m.type = 'button';
    m.dataset.area = a.id;
    m.setAttribute('aria-label', `${a.n}. ${a.label}`);
    m.append(el('span', 'mark-n', String(a.n)), el('span', 'mark-label', a.label));
    m.addEventListener('click', () => pickArea(a.id));
    layer.appendChild(m);
  }
  syncOpenAreas();
}

function marksFor(fullPick) {
  const out = [];
  for (const a of visibleAreas(fullPick)) {
    const p = typeof a.mark === 'function' ? a.mark(fullPick) : a.mark;
    if (Array.isArray(p) && p.length === 3) out.push({ id: a.id, p });
  }
  return out;
}

const MARK_GAP = 52;

// A marker is for tapping. A drag or pinch that starts on one belongs to the room under it.
const heldMarks = new Map();
$('marksLayer').addEventListener('pointerdown', (e) => heldMarks.set(e.pointerId, e));
$('marksLayer').addEventListener('pointermove', (e) => {
  const d = heldMarks.get(e.pointerId);
  if (!d || Math.hypot(e.clientX - d.clientX, e.clientY - d.clientY) < 7) return;
  heldMarks.delete(e.pointerId);
  // the canvas takes the finger over from here
  $('sceneCanvas').dispatchEvent(new PointerEvent('pointerdown', d));
});
for (const t of ['pointerup', 'pointercancel']) $('marksLayer').addEventListener(t, (e) => heldMarks.delete(e.pointerId));

function layoutMarks(list, { w, h }) {
  const byId = new Map([...$('marksLayer').children].map((m) => [m.dataset.area, m]));
  const vis = [];
  for (const m of list) {
    const node = byId.get(m.id);
    if (!node) continue;
    const ok = !m.hidden && m.depth > 1 && m.x > -20 && m.x < w + 20 && m.y > -20 && m.y < h + 20;
    node.classList.toggle('gone', !ok);
    if (ok) vis.push({ node, m, x: clamp(m.x, 28, w - 28), y: clamp(m.y, 28, h - 28) });
  }
  vis.sort((p, q) => p.m.depth - q.m.depth);
  for (let pass = 0; pass < 10; pass++) {
    let moved = false;
    for (let i = 0; i < vis.length; i++) {
      for (let j = i + 1; j < vis.length; j++) {
        const a = vis[i], b = vis[j];
        let dx = b.x - a.x, dy = b.y - a.y;
        const d = Math.hypot(dx, dy);
        if (d >= MARK_GAP) continue;
        if (d < 0.5) { dx = 0; dy = 1; } else { dx /= d; dy /= d; }
        const push = (MARK_GAP - d) / 2 + 0.5;
        a.x = clamp(a.x - dx * push, 28, w - 28); a.y = clamp(a.y - dy * push, 28, h - 28);
        b.x = clamp(b.x + dx * push, 28, w - 28); b.y = clamp(b.y + dy * push, 28, h - 28);
        moved = true;
      }
    }
    if (!moved) break;
  }
  // The marker the visitor faces lights up. The panel stays where it is.
  let lit = null, best = 34;
  const open = vis.find((v) => v.m.id === openAreaId && v.m.angle < best);
  if (open) { best = -1; lit = openAreaId; }
  for (const v of vis) if (v.m.angle < best) { best = v.m.angle; lit = v.m.id; }
  litAreaId = lit;
  for (const v of vis) {
    v.node.style.transform = `translate(${v.x.toFixed(1)}px, ${v.y.toFixed(1)}px)`;
    v.node.classList.toggle('lit', v.m.id === lit);
    v.node.classList.toggle('flip', v.x > w - 190);
  }
  for (const [id, node] of byId) if (id !== lit) node.classList.remove('lit');
}

// ---------------------------------------------------------------- floor plan
let planInfo = null;

function buildPlan() {
  if (!planInfo && matchMedia('(max-width: 899px)').matches) {
    // on a phone the plan starts folded so it does not crowd the room
    $('plan').classList.add('folded');
    $('planToggle').setAttribute('aria-expanded', 'false');
    $('planToggle').setAttribute('aria-label', 'Show the floor plan');
  }
  const svg = $('planSvg');
  const floor = room.walk?.floor?.length ? room.walk.floor : [[0, 0, room.size?.wall || 120, room.size?.depth || 96]];
  const x0 = Math.min(...floor.map((r) => r[0])), y0 = Math.min(...floor.map((r) => r[1]));
  const x1 = Math.max(...floor.map((r) => r[2])), y1 = Math.max(...floor.map((r) => r[3]));
  const W = x1 - x0, D = y1 - y0;
  const small = matchMedia('(max-width: 899px)').matches;
  const s = Math.min((small ? 92 : 128) / W, (small ? 104 : 170) / D);
  svg.setAttribute('width', String(Math.round(W * s)));
  svg.setAttribute('height', String(Math.round(D * s)));
  svg.setAttribute('viewBox', `${x0} ${y0} ${W} ${D}`);
  svg.textContent = '';
  const mk = (tag, attrs, parent = svg) => {
    const n = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    parent.appendChild(n);
    return n;
  };
  for (const r of floor) mk('rect', { x: r[0], y: r[1], width: r[2] - r[0], height: r[3] - r[1], class: 'pl-floor' });
  const things = mk('g', { class: 'pl-things' });
  const cone = mk('path', { class: 'pl-cone' });
  const dot = mk('circle', { r: 5 / s, class: 'pl-dot' });
  const marks = mk('g', { class: 'pl-marks' });
  planInfo = { svg, s, things, cone, dot, marks, x0, y0 };
}

function updatePlanThings(sceneData, fullPick) {
  if (!planInfo) return;
  const { things, marks, s } = planInfo;
  things.textContent = '';
  for (const t of sceneData.things) {
    if (t.group === 'shell' || !t.box) continue;
    const r = document.createElementNS(SVGNS, 'rect');
    r.setAttribute('x', t.box[0][0]);
    r.setAttribute('y', t.box[0][1]);
    r.setAttribute('width', Math.max(0.5, t.box[1][0] - t.box[0][0]));
    r.setAttribute('height', Math.max(0.5, t.box[1][1] - t.box[0][1]));
    things.appendChild(r);
  }
  marks.textContent = '';
  for (const m of marksFor(fullPick)) {
    const a = areaById(m.id);
    const g = document.createElementNS(SVGNS, 'g');
    const c = document.createElementNS(SVGNS, 'circle');
    c.setAttribute('cx', m.p[0]); c.setAttribute('cy', m.p[1]); c.setAttribute('r', 6 / s);
    const tx = document.createElementNS(SVGNS, 'text');
    tx.setAttribute('x', m.p[0]); tx.setAttribute('y', m.p[1]); tx.setAttribute('font-size', 8 / s);
    tx.textContent = String(a.n);
    g.append(c, tx);
    marks.appendChild(g);
  }
}

function updatePlanEye(e) {
  if (!planInfo) return;
  const { cone, dot, s } = planInfo;
  const r = 46 / s, half = (e.hfov * Math.PI) / 360;
  const a1 = e.yaw - half, a2 = e.yaw + half;
  const p = (a) => `${(e.x + Math.sin(a) * r).toFixed(1)} ${(e.y - Math.cos(a) * r).toFixed(1)}`;
  cone.setAttribute('d', `M ${e.x.toFixed(1)} ${e.y.toFixed(1)} L ${p(a1)} A ${r.toFixed(1)} ${r.toFixed(1)} 0 0 1 ${p(a2)} Z`);
  dot.setAttribute('cx', e.x.toFixed(1));
  dot.setAttribute('cy', e.y.toFixed(1));
}

$('planSvg').addEventListener('click', (e) => {
  if (!view || !planInfo) return;
  const svg = $('planSvg');
  const pt = svg.createSVGPoint();
  pt.x = e.clientX;
  pt.y = e.clientY;
  const m = svg.getScreenCTM();
  if (!m) return;
  const p = pt.matrixTransform(m.inverse());
  view.walkTo(p.x, p.y, { ring: true });
});

$('planToggle').addEventListener('click', () => {
  const folded = $('plan').classList.toggle('folded');
  $('planToggle').setAttribute('aria-expanded', folded ? 'false' : 'true');
  $('planToggle').setAttribute('aria-label', folded ? 'Show the floor plan' : 'Fold the floor plan');
});

// ---------------------------------------------------------------- price list, pins, notices
function renderBreakdown(priceInfo) {
  const list = $('lineList');
  list.textContent = '';
  const subs = subtotals(priceInfo);
  const groups = [...areas.filter((a) => subs.has(a.id)).map((a) => ({ key: a.id, label: a.label, n: a.n }))];
  if (subs.has('') || [...subs.keys()].some((k) => k && !areaById(k))) groups.push({ key: null, label: 'Other', n: null });

  for (const g of groups) {
    const lines = priceInfo.lines.filter((l) => (g.key === null ? !l.area || !areaById(l.area) : l.area === g.key));
    if (!lines.length) continue;
    const box = el('div', 'line-group');
    box.dataset.area = g.key ?? '';
    const head = el('div', 'line-group-head');
    if (g.n) head.appendChild(el('span', 'num sm', String(g.n)));
    head.appendChild(el('h3', '', lines.every((l) => l.id.startsWith('pin-')) ? 'Your requests' : g.label));
    const sum = lines.reduce((t, l) => t + (l.sum || 0), 0);
    const open = lines.filter((l) => l.sum === null || l.sum === undefined).length;
    const sub = el('b', 'line-sub', costText({ sum, open, n: lines.length }).replace(/^\+ /, ''));
    sub.dataset.sum = String(sum);
    head.appendChild(sub);
    box.appendChild(head);
    for (const line of lines) {
      const row = el('div', 'line-row');
      row.appendChild(el('span', '', `${line.label}${line.qty && line.qty > 1 ? ` (x${line.qty})` : ''}`));
      if (line.amount === null || line.amount === undefined) row.appendChild(el('span', 'line-tbd', 'Aaron will price this'));
      else row.appendChild(el('b', '', money(line.sum ?? line.amount)));
      box.appendChild(row);
    }
    list.appendChild(box);
  }
  for (const text of room.notes?.(model.settle(room, state.pick)) || []) list.appendChild(el('p', 'section-help price-note', text));
}

function refreshPrices(priceInfo = getPriceInfo()) {
  if (postEnabled) {
    for (const card of $('pinsList').children) {
      const amount = priceInfo.pinPrices[card.dataset.pinN];
      card.querySelector('.pin-price-tag').textContent = amount == null ? 'Aaron will price this' : money(amount);
    }
  }
  renderBreakdown(priceInfo);
  updateTotalUi(priceInfo);
  scheduleDeltas();
}

function renderPinsList() {
  const list = $('pinsList');
  list.textContent = '';
  const pins = state.pins || [];
  $('pinsEmptyHelp').hidden = pins.length > 0;

  pins.forEach((pin) => {
    const card = el('div', 'pin-card');
    card.dataset.pinN = String(pin.n);
    const head = el('div', 'pin-card-head');
    const badge = el('span', 'pin-badge');
    badge.append(el('span', 'pin-num', String(pin.n)), el('span', '', pin.thing ? `Note on ${pin.thing.replace(/_|-/g, ' ')}` : `Note ${pin.n}`));
    head.append(badge, el('span', 'pin-price-tag', 'Aaron will price this'));

    const ta = el('textarea', 'pin-input');
    ta.rows = 2;
    ta.maxLength = 500;
    ta.placeholder = 'Say what you would like here';
    ta.setAttribute('aria-label', `Request note for pin ${pin.n}`);
    ta.value = pin.text || '';
    let editSnapshot = null;
    ta.addEventListener('focus', () => { editSnapshot = clone(state); });
    ta.addEventListener('input', () => {
      const target = state.pins.find((p) => p.n === pin.n);
      if (target) {
        target.text = ta.value.slice(0, 500);
        persistStateOnly();
        if (postEnabled) refreshPrices();
        updateSendHref();
      }
    });
    ta.addEventListener('blur', () => {
      if (editSnapshot && JSON.stringify(editSnapshot) !== JSON.stringify(state)) {
        undoStack.push(editSnapshot);
        if (undoStack.length > 50) undoStack.shift();
        redoStack = [];
        syncHistoryButtons();
      }
      editSnapshot = null;
    });

    const rm = el('button', 'pin-remove');
    rm.type = 'button';
    rm.appendChild(icon('close'));
    rm.appendChild(el('span', '', 'Remove'));
    rm.addEventListener('click', () => {
      const next = clone(state);
      next.pins = next.pins.filter((p) => p.n !== pin.n).map((p, idx) => ({ ...p, n: idx + 1 }));
      applyState(next, { pushUndo: true });
    });
    card.append(head, ta, rm);
    list.appendChild(card);
  });
}

function renderPinDots(projected) {
  const overlay = $('pinsOverlay');
  overlay.textContent = '';
  for (const pt of projected || []) {
    if (!pt.visible) continue;
    const btn = el('button', 'pin-dot', String(pt.n));
    btn.type = 'button';
    btn.style.left = `${pt.x.toFixed(1)}px`;
    btn.style.top = `${pt.y.toFixed(1)}px`;
    btn.setAttribute('aria-label', `Go to your note ${pt.n}`);
    btn.addEventListener('click', () => {
      const card = $('pinsList').querySelector(`[data-pin-n="${pt.n}"]`);
      if (card) {
        card.scrollIntoView({ behavior: calmMotion.matches ? 'auto' : 'smooth', block: 'center' });
        card.querySelector('textarea')?.focus();
      }
    });
    overlay.appendChild(btn);
  }
}

function renderNotices(sceneData) {
  const box = $('stageNotices');
  box.textContent = '';
  const add = (text, withUndo) => {
    const row = el('div', 'notice');
    row.appendChild(el('span', '', text));
    if (withUndo && undoStack.length > 0) {
      const undo = el('button', 'notice-undo', 'Undo');
      undo.type = 'button';
      undo.addEventListener('click', doUndo);
      row.appendChild(undo);
    }
    box.appendChild(row);
  };
  for (const note of activeFixNotes) add(note.text, true);
  for (const prob of sceneData.problems || []) add(prob.text, false);
}

function syncOpenDoorsBtn() {
  const btn = $('openDoorsBtn');
  const info = view?.getOpenState ? view.getOpenState() : { total: 0, allOpen: false };
  btn.hidden = info.total === 0;
  $('openDoorsText').textContent = info.allOpen ? 'Close doors' : 'Open doors';
  btn.setAttribute('aria-pressed', info.allOpen ? 'true' : 'false');
}

function syncArrangeUi(fullPick = settledPick()) {
  const bar = $('arrangeBar');
  $('arrangeBtn').setAttribute('aria-pressed', arrangeMode ? 'true' : 'false');
  bar.hidden = !arrangeMode;
  document.body.classList.toggle('arranging', arrangeMode);
  const items = (room.items ? room.items(fullPick) : []).filter((it) => it.on && it.on.length);
  if (arrangeMode && !selectedItemId && items.length === 1) selectedItemId = items[0].id;
  const selItem = items.find((it) => it.id === selectedItemId);
  $('arrangeLabel').textContent = selItem ? `${selItem.label}: drag it, or use the arrow keys` : 'Tap a small thing to move it';
  $('rotateItemBtn').disabled = !selItem;
  $('putBackBtn').disabled = !selItem;
  view?.setArrangeMode(arrangeMode, selectedItemId);
}

function syncPinModeUi() {
  $('pinModeBtn').setAttribute('aria-pressed', pinMode ? 'true' : 'false');
  $('pinListAddBtn').setAttribute('aria-pressed', pinMode ? 'true' : 'false');
  $('pinHint').hidden = !pinMode;
  view?.setPinMode(pinMode);
}

function syncHistoryButtons() {
  $('undoBtn').disabled = undoStack.length === 0;
  $('redoBtn').disabled = redoStack.length === 0;
}

function persistStateOnly() {
  try {
    localStorage.setItem(storageKey, JSON.stringify(state));
  } catch {
    // Storage may be full or blocked.
  }
  const hash = `#d=${model.encode(state)}`;
  if (location.hash !== hash) history.replaceState(null, '', hash);
}

function updateSendHref() {
  if (!postEnabled) $('sendBtn').href = buildSendData(state).mailtoUrl;
}

// ---------------------------------------------------------------- the one place state changes
const thingSig = (t) => JSON.stringify([t.prims, t.at, t.open, t.box]);

function changedThings(sceneData) {
  const sigs = new Map();
  for (const t of sceneData.things) if (t.group !== 'shell') sigs.set(t.id, thingSig(t));
  const changed = [];
  if (prevSigs) for (const [id, s] of sigs) if (prevSigs.get(id) !== s) changed.push(id);
  prevSigs = sigs;
  return changed;
}

function applyState(rawNext, { pushUndo = false, rebuildScene = true, fixNotes = null, flash = false, turn = true } = {}) {
  const prev = clone(state);
  const fixed = settledFix(rawNext.pick || {});
  const normalized = model.normalize(room, { ...rawNext, pick: fixed.pick });

  if (pushUndo && JSON.stringify(prev) !== JSON.stringify(normalized)) {
    undoStack.push(prev);
    if (undoStack.length > 50) undoStack.shift();
    redoStack = [];
  }

  state = normalized;
  activeFixNotes = fixNotes !== null ? fixNotes : fixed.notes || [];
  persistStateOnly();

  const sceneData = model.build(room, state);
  currentScene = sceneData;
  const fullPick = sceneData.pick || settledPick(state.pick);
  currentAt = sceneData.at || {};
  const priceInfo = getPriceInfo(state);
  const changed = changedThings(sceneData);

  if (rebuildScene && view) {
    view.setScene(sceneData, typeof room.today === 'function' ? room.today() : [], room.surfaces ? room.surfaces(fullPick) : [], room.items ? room.items(fullPick) : [], currentAt);
    view.setPins(state.pins);
    view.setMarks(marksFor(fullPick));
  }
  updatePlanThings(sceneData, fullPick);

  renderAreas(fullPick, priceInfo);
  syncLookButtons(fullPick);
  renderPinsList();
  refreshPrices(priceInfo);
  renderNotices(sceneData);
  syncArrangeUi(fullPick);
  syncOpenDoorsBtn();
  syncHistoryButtons();
  updateSendHref();

  if (flash && view && changed.length && changed.length <= 30) view.flash(changed, { turn });
}

function doUndo() {
  if (!undoStack.length) return;
  redoStack.push(clone(state));
  applyState(undoStack.pop(), { pushUndo: false, fixNotes: [] });
}

function doRedo() {
  if (!redoStack.length) return;
  undoStack.push(clone(state));
  applyState(redoStack.pop(), { pushUndo: false, fixNotes: [] });
}

// ---------------------------------------------------------------- wiring
$('undoBtn').addEventListener('click', doUndo);
$('redoBtn').addEventListener('click', doRedo);

$('openDoorsBtn').addEventListener('click', () => {
  if (!view) return;
  view.setAllOpen(!view.getOpenState().allOpen);
  syncOpenDoorsBtn();
});

// The wheel zooms the lens even when the pointer is over a marker or a note.
for (const layer of [$('marksLayer'), $('pinsOverlay')]) {
  layer.addEventListener('wheel', (e) => {
    e.preventDefault();
    $('sceneCanvas').dispatchEvent(new WheelEvent('wheel', { deltaY: e.deltaY, cancelable: true }));
  }, { passive: false });
}

$('turnBtn').addEventListener('click', () => view?.turnAround());

for (const b of $('walkPad').querySelectorAll('[data-move]')) {
  const [f, s] = b.dataset.move.split(',').map(Number);
  const stop = () => view?.setMove(0, 0);
  b.addEventListener('pointerdown', (e) => {
    try { b.setPointerCapture(e.pointerId); } catch {}
    dismissHint();
    view?.setMove(f, s);
  });
  b.addEventListener('pointerup', stop);
  b.addEventListener('pointercancel', stop);
  b.addEventListener('lostpointercapture', stop);
}

$('arrangeBtn').addEventListener('click', () => {
  arrangeMode = !arrangeMode;
  if (arrangeMode) {
    pinMode = false;
    syncPinModeUi();
    const items = (room.items ? room.items(settledPick()) : []).filter((it) => it.on && it.on.length);
    if (!selectedItemId && items.length) selectedItemId = items[0].id;
  } else selectedItemId = null;
  syncArrangeUi();
});

$('arrangeDoneBtn').addEventListener('click', () => {
  arrangeMode = false;
  selectedItemId = null;
  syncArrangeUi();
});

function moveSelected(fn) {
  if (!selectedItemId) return;
  const fullPick = settledPick();
  const item = (room.items ? room.items(fullPick) : []).find((it) => it.id === selectedItemId);
  if (!item) return;
  const cur = state.at[selectedItemId] || currentAt[selectedItemId] || item.home;
  const placed = cur && placeFn(fullPick, currentAt, selectedItemId, fn(item, cur));
  if (!placed) return;
  const next = clone(state);
  next.at[selectedItemId] = placed;
  applyState(next, { pushUndo: true });
}

$('rotateItemBtn').addEventListener('click', () => moveSelected((item, cur) => {
  const rots = item.rots?.length ? item.rots : [0, 90, 180, 270];
  return { ...cur, rot: rots[(rots.indexOf(cur.rot ?? rots[0]) + 1) % rots.length] };
}));
$('putBackBtn').addEventListener('click', () => moveSelected((item) => ({ ...item.home })));

const togglePinMode = () => {
  pinMode = !pinMode;
  if (pinMode) {
    arrangeMode = false;
    selectedItemId = null;
    syncArrangeUi();
  }
  syncPinModeUi();
};
$('pinModeBtn').addEventListener('click', togglePinMode);
$('pinListAddBtn').addEventListener('click', togglePinMode);
$('pinCancelBtn').addEventListener('click', () => { pinMode = false; syncPinModeUi(); });

// Arrow keys nudge the selected small thing while moving things.
window.addEventListener('keydown', (e) => {
  if (!arrangeMode || !selectedItemId) return;
  if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
  const step = e.shiftKey ? 0.5 : 2;
  const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
  if (!d) return;
  e.preventDefault();
  moveSelected((item, cur) => ({ ...cur, u: cur.u + d[0], v: cur.v + d[1] }));
});

// Before and after
function setSplit(pct) {
  comparePct = clamp(pct, 0, 100);
  $('compareLayer').style.setProperty('--split', `${comparePct}%`);
  $('compareRange').value = String(Math.round(comparePct));
  view?.setCompare($('compareToggle').checked, comparePct);
}
$('compareToggle').addEventListener('change', () => {
  $('compareLayer').hidden = !$('compareToggle').checked;
  setSplit(comparePct);
});
$('compareRange').addEventListener('input', () => setSplit(Number($('compareRange').value)));

let draggingSplit = false;
const moveSplitFromPointer = (x) => {
  const rect = $('viewport').getBoundingClientRect();
  setSplit(((x - rect.left) / Math.max(1, rect.width)) * 100);
};
const grip = $('compareGrip');
grip.addEventListener('pointerdown', (e) => {
  e.stopPropagation();
  try { grip.setPointerCapture(e.pointerId); } catch {}
  draggingSplit = true;
  moveSplitFromPointer(e.clientX);
});
grip.addEventListener('pointermove', (e) => { if (draggingSplit) moveSplitFromPointer(e.clientX); });
grip.addEventListener('pointerup', () => { draggingSplit = false; });
grip.addEventListener('pointercancel', () => { draggingSplit = false; });
grip.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowLeft') { e.preventDefault(); setSplit(comparePct - 5); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); setSplit(comparePct + 5); }
});

$('copyLinkBtn').addEventListener('click', async () => {
  const label = $('copyLinkBtn').querySelector('span');
  try {
    await navigator.clipboard.writeText(buildSendData(state).shareUrl);
    label.textContent = 'Copied';
  } catch {
    label.textContent = 'Link is in the address bar';
  }
  setTimeout(() => { label.textContent = 'Copy link'; }, 1800);
});

$('resetBtn').addEventListener('click', () => applyState({ v: 1, pick: {}, at: {}, pins: [] }, { pushUndo: true, fixNotes: [] }));

if (postEnabled) {
  const send = el('button', 'send-btn');
  send.id = 'sendBtn';
  send.append(...$('sendBtn').childNodes);
  $('sendBtn').replaceWith(send);
  send.onclick = submit;
  $('closePhoto').onclick = () => $('photoView').close();
  $('photoView').onclick = (e) => {
    if (e.target === $('photoView')) $('photoView').close();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) schedulePoll();
    else pollRequests();
  });
} else $('sendBtn').addEventListener('click', updateSendHref);

window.addEventListener('hashchange', () => {
  if (!location.hash.startsWith('#d=')) return;
  const decoded = model.decode(location.hash.slice(3));
  if (decoded) applyState(decoded, { pushUndo: false, fixNotes: [] });
});

// First visit: three steps, shown once.
function dismissHint() {
  const h = $('firstHint');
  if (h.hidden) return;
  h.hidden = true;
  try { localStorage.setItem(hintKey, '1'); } catch {}
}
$('hintOk').addEventListener('click', dismissHint);

// ---------------------------------------------------------------- start
function boot() {
  view = initView();
  buildPlan();
  renderLooks();
  openAreaId = areas[0]?.id ?? null;
  applyState(state, { pushUndo: false, fixNotes: [] });
  if (postEnabled) pollRequests();
  if (view && spotOf(startArea)) view.goTo(spotOf(startArea), { instant: true });
  syncOpenAreas();

  let seen = false;
  try { seen = localStorage.getItem(hintKey) === '1'; } catch {}
  if (view && !seen) {
    $('firstHint').hidden = false;
  }
  if (/[?&]debug\b/.test(location.search)) window.__live = { view, areas, pickArea };
  const loading = $('loading');
  requestAnimationFrame(() => requestAnimationFrame(() => {
    loading.classList.add('done');
    setTimeout(() => { loading.hidden = true; }, 400);
    document.documentElement.dataset.ready = '1';
  }));
}

// Let the loading state paint before the heavy first build.
requestAnimationFrame(() => setTimeout(boot, 20));
