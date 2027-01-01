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

function money(n) {
  return (n < 0 ? '-$' : '$') + Math.abs(Math.round(n)).toLocaleString('en-US');
}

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
    // Ignore storage access errors.
  }
  return model.normalize(room, { v: 1, pick: {}, at: {}, pins: [] });
}

let state = loadInitialState();
let currentAt = {};
let undoStack = [];
let redoStack = [];
let activeFixNotes = [];
let arrangeMode = false;
let selectedItemId = null;
let pinMode = false;
let activeViewKey = Object.keys(room.views || {})[0] || 'front';
let comparePct = 50;
let shownTotal = null;
let totalAnimId = 0;
let view = null;

$('headTitle').textContent = room.title || 'Room Preview';
$('roomTitle').textContent = room.title || 'Room Preview';
document.title = room.title ? `${room.title} - Room Studio` : 'Room Studio';

// Initialize 3D view or WebGL-off fallback.
function initView() {
  const canvas = $('sceneCanvas');
  const stillImg = $('stillImg');
  const stillFallback = $('stillFallback');
  let hasGl = false;
  try {
    const probe = document.createElement('canvas');
    hasGl = Boolean(probe.getContext('webgl2') || probe.getContext('webgl'));
  } catch {
    hasGl = false;
  }

  if (!hasGl) {
    document.documentElement.classList.add('no-gl');
    if (stillDataUri) {
      stillImg.src = stillDataUri;
      stillImg.alt = `${room.title || 'Room'} preview`;
    } else {
      stillImg.hidden = true;
      stillFallback.hidden = false;
    }
    return null;
  }

  try {
    const v = createView({
      canvas,
      materials,
      room,
      calmMotion,
      placeFn: (itemId, want) => placeFn(state.pick, currentAt, itemId, want),
      onOpenToggle() {
        syncOpenDoorsBtn();
      },
      onSelectMovable(itemId, enteredArrange) {
        if (enteredArrange) arrangeMode = true;
        selectedItemId = itemId;
        syncArrangeUi();
      },
      onMoveMovable(itemId, placed) {
        state.at[itemId] = placed;
        currentAt[itemId] = placed;
        syncArrangeUi();
      },
      onMoveCommit(itemId, placed) {
        const next = clone(state);
        next.at[itemId] = placed;
        if (view) {
          const updatedPins = view.getPinPositions();
          for (const up of updatedPins) {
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
        next.pins.push({ n: next.pins.length + 1, thing: thing || '', p, text: '' });
        applyState(next, { pushUndo: true });
        const inputs = $('pinsList').querySelectorAll('textarea');
        const last = inputs[inputs.length - 1];
        if (last) last.focus();
      },
      onPinsProject(projected) {
        renderPinDots(projected);
      },
    });
    return v;
  } catch {
    document.documentElement.classList.add('no-gl');
    if (stillDataUri) {
      stillImg.src = stillDataUri;
    } else {
      stillImg.hidden = true;
      stillFallback.hidden = false;
    }
    return null;
  }
}

function getTodayThings() {
  return typeof room.today === 'function' ? room.today() : [];
}

function getPriceInfo(targetState = state) {
  const res = model.price(room, prices, targetState);
  const lines = Array.isArray(res?.lines) ? res.lines : [];
  const open = Array.isArray(res?.open) ? res.open : lines.filter((l) => l.amount == null).map((l) => l.id);
  const total = typeof res?.total === 'number' ? res.total : 0;
  const unpriced = open.length > 0;
  const allUnpriced = lines.length > 0 && open.length === lines.length;
  return { total, lines, unpriced, allUnpriced };
}

function formatTotalLabel(priceInfo) {
  return priceInfo.allUnpriced ? 'Price to come' : money(priceInfo.total);
}

function formatOptionValue(opt, pick) {
  const v = pick[opt.id];
  if (opt.type === 'choice') {
    return (opt.choices || []).find((c) => c.id === v)?.label || String(v ?? '');
  }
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
    const txt = (p.text || '').trim() || 'No note yet';
    return `- Pin #${p.n}${thingLbl}: ${txt}`;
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
  if (body.length > 1800) {
    body = `${header}See my picks in the link below:${footer}`.slice(0, 1799);
  }

  const recipients = (toRecipients || [])
    .map((s) => encodeURIComponent(s.trim()).replace(/%40/gi, '@'))
    .filter(Boolean)
    .join(',');
  const mailtoUrl = `mailto:${recipients}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;

  return {
    mailtoUrl,
    shareUrl: url,
    payload: {
      room: room.id,
      title: room.title,
      state: targetState,
      total: priceInfo.total,
      unpriced: priceInfo.unpriced,
      link: url,
    },
  };
}

export async function submit(targetState) {
  const { mailtoUrl, payload } = buildSendData(targetState);
  if (postEnabled) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 2500);
      await fetch('/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
    } catch {
      // Email still opens when optional server post fails.
    }
  }
  window.location.href = mailtoUrl;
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

  if (shownTotal === null || calmMotion.matches) {
    shownTotal = target;
    const text = money(target);
    outMain.textContent = text;
    outInline.textContent = text;
    return;
  }

  const start = shownTotal;
  const id = ++totalAnimId;
  const t0 = performance.now();
  function step(now) {
    if (id !== totalAnimId) return;
    const p = Math.min(1, Math.max(0, (now - t0) / 360));
    const eased = 1 - (1 - p) ** 3;
    const cur = Math.round(start + (target - start) * eased);
    shownTotal = cur;
    const text = money(cur);
    outMain.textContent = text;
    outInline.textContent = text;
    if (p < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

function renderViewTabs(fullPick = settledPick()) {
  const root = $('viewTabs');
  root.textContent = '';
  const visible = Object.entries(room.views || {}).filter(([, def]) => !def.when || def.when(fullPick));
  let viewChanged = false;
  if (visible.length && !visible.some(([k]) => k === activeViewKey)) {
    activeViewKey = visible[0][0];
    viewChanged = true;
  }
  visible.forEach(([key, def]) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'view-tab';
    btn.role = 'tab';
    btn.dataset.view = key;
    btn.textContent = def.label || (key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, ' '));
    btn.setAttribute('aria-selected', key === activeViewKey ? 'true' : 'false');
    btn.addEventListener('click', () => {
      activeViewKey = key;
      for (const child of root.children) {
        child.setAttribute('aria-selected', child.dataset.view === key ? 'true' : 'false');
      }
      view?.setView(room.views[key], calmMotion.matches);
    });
    root.appendChild(btn);
  });
  if (viewChanged && room.views?.[activeViewKey]) {
    view?.setView(room.views[activeViewKey], calmMotion.matches);
  }
}

function renderLooks() {
  const looks = room.looks || [];
  const sec = $('looksSection');
  const row = $('looksRow');
  if (!looks.length) {
    sec.hidden = true;
    return;
  }
  sec.hidden = false;
  row.textContent = '';

  const firstView = room.views?.[activeViewKey] || Object.values(room.views || {})[0];

  looks.forEach((lk, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'look-tile';
    btn.dataset.lookId = lk.id || String(idx);

    const img = document.createElement('img');
    img.className = 'look-thumb';
    img.alt = '';
    img.hidden = true;
    btn.appendChild(img);

    const name = document.createElement('span');
    name.className = 'look-name';
    name.textContent = lk.label;
    btn.appendChild(name);

    const lkNorm = model.normalize(room, { v: 1, pick: lk.pick || {}, at: {}, pins: [] });
    const lkPrice = getPriceInfo(lkNorm);
    const priceSpan = document.createElement('span');
    priceSpan.className = 'look-price';
    priceSpan.textContent = formatTotalLabel(lkPrice);
    btn.appendChild(priceSpan);

    btn.addEventListener('click', () => {
      const next = clone(state);
      next.pick = { ...lk.pick };
      applyState(next, { pushUndo: true });
    });

    row.appendChild(btn);

    if (view && firstView) {
      try {
        const thumbScene = model.build(room, lkNorm);
        const dataUrl = view.renderThumbnail(thumbScene, firstView, 240, 160);
        if (dataUrl) {
          img.src = dataUrl;
          img.hidden = false;
        }
      } catch {
        // Ignore thumbnail error; tile stays usable with text.
      }
    }
  });
}

function syncLookButtons(fullPick = settledPick()) {
  const looks = room.looks || [];
  const row = $('looksRow');
  [...row.children].forEach((btn, idx) => {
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

function renderOptions(fullPick = settledPick()) {
  const root = $('optionsRoot');
  root.textContent = '';

  const sections = [];
  const bySection = new Map();
  for (const opt of room.options || []) {
    const secName = opt.section || 'Options';
    if (!bySection.has(secName)) {
      bySection.set(secName, []);
      sections.push(secName);
    }
    bySection.get(secName).push(opt);
  }

  for (const secName of sections) {
    const visibleOpts = bySection.get(secName).filter((opt) => !opt.when || opt.when(fullPick));
    if (!visibleOpts.length) continue;

    const secEl = document.createElement('section');
    secEl.className = 'opt-section';
    const h2 = document.createElement('h2');
    h2.textContent = secName;
    secEl.appendChild(h2);

    for (const opt of visibleOpts) {

      if (opt.type === 'choice') {
        const fs = document.createElement('fieldset');
        fs.className = 'opt-group';
        const leg = document.createElement('legend');
        leg.className = 'opt-label';
        leg.textContent = opt.label;
        fs.appendChild(leg);

        if (opt.help) {
          const hp = document.createElement('p');
          hp.className = 'opt-help';
          hp.textContent = opt.help;
          fs.appendChild(hp);
        }

        const grid = document.createElement('div');
        grid.className = 'choice-grid';
        for (const ch of opt.choices || []) {
          const lbl = document.createElement('label');
          lbl.className = 'choice-tile';
          const inp = document.createElement('input');
          inp.type = 'radio';
          inp.name = `opt_${opt.id}`;
          inp.value = ch.id;
          inp.checked = fullPick[opt.id] === ch.id;
          inp.addEventListener('change', () => {
            if (!inp.checked) return;
            const next = clone(state);
            next.pick[opt.id] = ch.id;
            applyState(next, { pushUndo: true });
          });

          const dot = document.createElement('span');
          dot.className = 'choice-dot';
          dot.setAttribute('aria-hidden', 'true');

          const main = document.createElement('span');
          main.className = 'choice-main';
          main.textContent = ch.label;

          lbl.append(inp, dot, main);
          if (ch.help) {
            const chHelp = document.createElement('span');
            chHelp.className = 'choice-help';
            chHelp.textContent = ch.help;
            lbl.appendChild(chHelp);
          }
          grid.appendChild(lbl);
        }
        fs.appendChild(grid);
        secEl.appendChild(fs);
      } else if (opt.type === 'count' || opt.type === 'width') {
        const card = document.createElement('div');
        card.className = 'stepper-card';

        const info = document.createElement('div');
        info.className = 'stepper-info';
        const lbl = document.createElement('div');
        lbl.className = 'opt-label';
        lbl.textContent = opt.label;
        info.appendChild(lbl);
        if (opt.help) {
          const hp = document.createElement('p');
          hp.className = 'opt-help';
          hp.style.marginBottom = '0';
          hp.textContent = opt.help;
          info.appendChild(hp);
        }

        const ctrls = document.createElement('div');
        ctrls.className = 'stepper-ctrls';
        const val = Number(fullPick[opt.id] ?? opt.default);
        const step = opt.step || 1;
        const unit = opt.type === 'width' ? '"' : '';

        const dec = document.createElement('button');
        dec.type = 'button';
        dec.className = 'step-btn';
        dec.textContent = '\u2212';
        dec.setAttribute('aria-label', `Decrease ${opt.label}`);
        dec.disabled = val <= opt.min;
        dec.addEventListener('click', () => {
          const next = clone(state);
          next.pick[opt.id] = Math.max(opt.min, val - step);
          applyState(next, { pushUndo: true });
        });

        const valEl = document.createElement('span');
        valEl.className = 'step-val';
        valEl.textContent = `${val}${unit}`;

        const inc = document.createElement('button');
        inc.type = 'button';
        inc.className = 'step-btn';
        inc.textContent = '+';
        inc.setAttribute('aria-label', `Increase ${opt.label}`);
        inc.disabled = val >= opt.max;
        inc.addEventListener('click', () => {
          const next = clone(state);
          next.pick[opt.id] = Math.min(opt.max, val + step);
          applyState(next, { pushUndo: true });
        });

        ctrls.append(dec, valEl, inc);
        card.append(info, ctrls);
        secEl.appendChild(card);
      } else if (opt.type === 'toggle') {
        const lbl = document.createElement('label');
        lbl.className = 'toggle-tile';

        const inp = document.createElement('input');
        inp.type = 'checkbox';
        inp.checked = Boolean(fullPick[opt.id]);
        inp.addEventListener('change', () => {
          const next = clone(state);
          next.pick[opt.id] = inp.checked;
          applyState(next, { pushUndo: true });
        });

        const txt = document.createElement('span');
        txt.className = 'toggle-text';
        const b = document.createElement('b');
        b.textContent = opt.label;
        txt.appendChild(b);
        if (opt.help) {
          const sp = document.createElement('span');
          sp.textContent = opt.help;
          txt.appendChild(sp);
        }

        const pill = document.createElement('span');
        pill.className = 'toggle-pill';
        pill.setAttribute('aria-hidden', 'true');

        lbl.append(inp, txt, pill);
        secEl.appendChild(lbl);
      }
    }

    root.appendChild(secEl);
  }
}

function renderBreakdown(priceInfo) {
  const list = $('lineList');
  list.textContent = '';

  for (const line of priceInfo.lines) {
    const row = document.createElement('div');
    row.className = 'line-row';

    const left = document.createElement('span');
    const qtySuffix = line.qty && line.qty > 1 ? ` (x${line.qty})` : '';
    left.textContent = `${line.label}${qtySuffix}`;

    const right = document.createElement(line.amount === null || line.amount === undefined ? 'span' : 'b');
    if (line.amount === null || line.amount === undefined) {
      right.className = 'line-tbd';
      right.textContent = 'Aaron will price this';
    } else {
      right.textContent = money(line.amount);
    }

    row.append(left, right);
    list.appendChild(row);
  }
}

function renderPinsList() {
  const list = $('pinsList');
  const help = $('pinsEmptyHelp');
  list.textContent = '';
  const pins = state.pins || [];
  help.hidden = pins.length > 0;

  pins.forEach((pin) => {
    const card = document.createElement('div');
    card.className = 'pin-card';
    card.dataset.pinN = String(pin.n);

    const head = document.createElement('div');
    head.className = 'pin-card-head';

    const badge = document.createElement('span');
    badge.className = 'pin-badge';
    const num = document.createElement('span');
    num.className = 'pin-num';
    num.textContent = String(pin.n);
    const title = document.createElement('span');
    title.textContent = pin.thing ? `Pin on ${pin.thing.replace(/_/g, ' ')}` : `Pin #${pin.n}`;
    badge.append(num, title);

    const priceTag = document.createElement('span');
    priceTag.className = 'pin-price-tag';
    priceTag.textContent = 'Aaron will price this';

    head.append(badge, priceTag);

    const ta = document.createElement('textarea');
    ta.className = 'pin-input';
    ta.rows = 2;
    ta.maxLength = 500;
    ta.placeholder = 'Describe what you would like here';
    ta.setAttribute('aria-label', `Request note for pin ${pin.n}`);
    // Never render link text as HTML; textarea.value sets plain text safely.
    ta.value = pin.text || '';

    let editSnapshot = null;
    ta.addEventListener('focus', () => {
      editSnapshot = clone(state);
    });
    ta.addEventListener('input', () => {
      const target = state.pins.find((p) => p.n === pin.n);
      if (target) {
        target.text = ta.value.slice(0, 500);
        persistStateOnly();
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

    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'pin-remove';
    rm.textContent = 'Remove';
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
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pin-dot';
    btn.style.left = `${pt.x.toFixed(1)}px`;
    btn.style.top = `${pt.y.toFixed(1)}px`;
    btn.textContent = String(pt.n);
    btn.setAttribute('aria-label', `Focus pin ${pt.n}`);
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

  for (const note of activeFixNotes) {
    const row = document.createElement('div');
    row.className = 'notice';
    const msg = document.createElement('span');
    msg.textContent = note.text;
    row.appendChild(msg);

    if (undoStack.length > 0) {
      const undo = document.createElement('button');
      undo.type = 'button';
      undo.className = 'notice-undo';
      undo.textContent = 'Undo';
      undo.addEventListener('click', doUndo);
      row.appendChild(undo);
    }
    box.appendChild(row);
  }

  for (const prob of sceneData.problems || []) {
    const row = document.createElement('div');
    row.className = 'notice';
    const msg = document.createElement('span');
    msg.textContent = prob.text;
    row.appendChild(msg);
    box.appendChild(row);
  }
}

function syncOpenDoorsBtn() {
  const btn = $('openDoorsBtn');
  if (!btn) return;
  const info = view?.getOpenState ? view.getOpenState() : { total: 0, allOpen: false };
  btn.hidden = info.total === 0;
  btn.textContent = info.allOpen ? 'Close all doors' : 'Open all doors';
  btn.setAttribute('aria-pressed', info.allOpen ? 'true' : 'false');
}

function syncArrangeUi(fullPick = settledPick()) {
  const btn = $('arrangeBtn');
  const bar = $('arrangeBar');
  const lbl = $('arrangeLabel');
  const rotBtn = $('rotateItemBtn');
  const putBtn = $('putBackBtn');
  btn.setAttribute('aria-pressed', arrangeMode ? 'true' : 'false');
  bar.hidden = !arrangeMode;

  const items = (room.items ? room.items(fullPick) : []).filter((it) => it.on && it.on.length);
  if (arrangeMode && !selectedItemId && items.length === 1) {
    selectedItemId = items[0].id;
  }
  const selItem = items.find((it) => it.id === selectedItemId);
  lbl.textContent = selItem
    ? `${selItem.label}: drag or use arrow keys`
    : 'Tap a small item to move it';
  rotBtn.disabled = !selItem;
  putBtn.disabled = !selItem;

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
    // Ignore storage quota errors.
  }
  const hash = `#d=${model.encode(state)}`;
  if (location.hash !== hash) {
    history.replaceState(null, '', hash);
  }
}

function updateSendHref() {
  const { mailtoUrl } = buildSendData(state);
  $('sendBtn').href = mailtoUrl;
}

function applyState(rawNext, { pushUndo = false, rebuildScene = true, fixNotes = null } = {}) {
  const prev = clone(state);
  const fixed = settledFix(rawNext.pick || {});
  const normalized = model.normalize(room, { ...rawNext, pick: fixed.pick });

  if (pushUndo && JSON.stringify(prev) !== JSON.stringify(normalized)) {
    undoStack.push(prev);
    if (undoStack.length > 50) undoStack.shift();
    redoStack = [];
  }

  state = normalized;
  activeFixNotes = fixNotes !== null ? fixNotes : (fixed.notes || []);
  persistStateOnly();

  const sceneData = model.build(room, state);
  const fullPick = sceneData.pick || settledPick(state.pick);
  currentAt = sceneData.at || {};
  const priceInfo = getPriceInfo(state);

  if (rebuildScene && view) {
    const surfaces = room.surfaces ? room.surfaces(fullPick) : [];
    const items = room.items ? room.items(fullPick) : [];
    view.setScene(sceneData, getTodayThings(), surfaces, items, currentAt);
    view.setPins(state.pins);
  }

  renderViewTabs(fullPick);
  renderOptions(fullPick);
  syncLookButtons(fullPick);
  renderPinsList();
  renderBreakdown(priceInfo);
  updateTotalUi(priceInfo);
  renderNotices(sceneData);
  syncArrangeUi(fullPick);
  syncOpenDoorsBtn();
  syncHistoryButtons();
  updateSendHref();
}

function doUndo() {
  if (!undoStack.length) return;
  redoStack.push(clone(state));
  const prev = undoStack.pop();
  applyState(prev, { pushUndo: false, fixNotes: [] });
}

function doRedo() {
  if (!redoStack.length) return;
  undoStack.push(clone(state));
  const next = redoStack.pop();
  applyState(next, { pushUndo: false, fixNotes: [] });
}

// Wire controls
$('undoBtn').addEventListener('click', doUndo);
$('redoBtn').addEventListener('click', doRedo);

$('openDoorsBtn').addEventListener('click', () => {
  if (!view) return;
  const { allOpen } = view.getOpenState();
  view.setAllOpen(!allOpen);
  syncOpenDoorsBtn();
});

$('arrangeBtn').addEventListener('click', () => {
  arrangeMode = !arrangeMode;
  if (arrangeMode) {
    pinMode = false;
    syncPinModeUi();
    const fullPick = settledPick();
    const items = (room.items ? room.items(fullPick) : []).filter((it) => it.on && it.on.length);
    if (!selectedItemId && items.length) selectedItemId = items[0].id;
  } else {
    selectedItemId = null;
  }
  syncArrangeUi();
});

$('arrangeDoneBtn').addEventListener('click', () => {
  arrangeMode = false;
  selectedItemId = null;
  syncArrangeUi();
});

$('rotateItemBtn').addEventListener('click', () => {
  if (!selectedItemId) return;
  const fullPick = settledPick();
  const items = room.items ? room.items(fullPick) : [];
  const item = items.find((it) => it.id === selectedItemId);
  if (!item) return;
  const rots = item.rots && item.rots.length ? item.rots : [0, 90, 180, 270];
  const curSpot = state.at[selectedItemId] || currentAt[selectedItemId] || item.home;
  const cur = curSpot?.rot ?? rots[0];
  const idx = rots.indexOf(cur);
  const nextRot = rots[(idx + 1) % rots.length];
  const placed = placeFn(fullPick, currentAt, selectedItemId, {
    ...curSpot,
    rot: nextRot,
  });
  if (!placed) return;
  const next = clone(state);
  next.at[selectedItemId] = placed;
  applyState(next, { pushUndo: true });
});

$('putBackBtn').addEventListener('click', () => {
  if (!selectedItemId) return;
  const fullPick = settledPick();
  const items = room.items ? room.items(fullPick) : [];
  const item = items.find((it) => it.id === selectedItemId);
  if (!item?.home) return;
  const placed = placeFn(fullPick, currentAt, selectedItemId, { ...item.home });
  if (!placed) return;
  const next = clone(state);
  next.at[selectedItemId] = placed;
  applyState(next, { pushUndo: true });
});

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
$('pinCancelBtn').addEventListener('click', () => {
  pinMode = false;
  syncPinModeUi();
});

// Arrow keys nudge selected movable item in Arrange mode.
window.addEventListener('keydown', (e) => {
  if (!arrangeMode || !selectedItemId) return;
  if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
  const step = e.shiftKey ? 0.5 : 2;
  const deltas = {
    ArrowLeft: [-step, 0],
    ArrowRight: [step, 0],
    ArrowUp: [0, -step],
    ArrowDown: [0, step],
  }[e.key];
  if (!deltas) return;
  e.preventDefault();

  const fullPick = settledPick();
  const item = (room.items ? room.items(fullPick) : []).find((it) => it.id === selectedItemId);
  const cur = state.at[selectedItemId] || currentAt[selectedItemId] || item?.home;
  if (!cur) return;
  const placed = placeFn(fullPick, currentAt, selectedItemId, {
    ...cur,
    u: cur.u + deltas[0],
    v: cur.v + deltas[1],
  });
  if (!placed) return;
  const next = clone(state);
  next.at[selectedItemId] = placed;
  applyState(next, { pushUndo: true });
});

// Before/after split slider
function setSplit(pct) {
  comparePct = clamp(pct, 0, 100);
  $('compareLayer').style.setProperty('--split', `${comparePct}%`);
  $('compareRange').value = String(Math.round(comparePct));
  view?.setCompare($('compareToggle').checked, comparePct);
}

$('compareToggle').addEventListener('change', () => {
  const on = $('compareToggle').checked;
  $('compareLayer').hidden = !on;
  setSplit(comparePct);
});

$('compareRange').addEventListener('input', () => {
  setSplit(Number($('compareRange').value));
});

let draggingSplit = false;
const moveSplitFromPointer = (clientX) => {
  const rect = $('viewport').getBoundingClientRect();
  setSplit(((clientX - rect.left) / Math.max(1, rect.width)) * 100);
};
$('compareGrip').addEventListener('pointerdown', (e) => {
  e.stopPropagation();
  try { $('compareGrip').setPointerCapture(e.pointerId); } catch {}
  draggingSplit = true;
  moveSplitFromPointer(e.clientX);
});
$('compareGrip').addEventListener('pointermove', (e) => {
  if (draggingSplit) moveSplitFromPointer(e.clientX);
});
$('compareGrip').addEventListener('pointerup', () => {
  draggingSplit = false;
});
$('compareGrip').addEventListener('pointercancel', () => {
  draggingSplit = false;
});
$('compareGrip').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowLeft') {
    e.preventDefault();
    setSplit(comparePct - 5);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    setSplit(comparePct + 5);
  }
});

// Copy link & Reset & Email
$('copyLinkBtn').addEventListener('click', async () => {
  const btn = $('copyLinkBtn');
  const { shareUrl } = buildSendData(state);
  try {
    await navigator.clipboard.writeText(shareUrl);
    btn.textContent = 'Copied';
  } catch {
    btn.textContent = 'Link in bar';
  }
  setTimeout(() => {
    btn.textContent = 'Copy link';
  }, 1800);
});

$('resetBtn').addEventListener('click', () => {
  applyState({ v: 1, pick: {}, at: {}, pins: [] }, { pushUndo: true, fixNotes: [] });
});

$('sendBtn').addEventListener('click', (e) => {
  updateSendHref();
  if (postEnabled) {
    e.preventDefault();
    submit(state);
  }
});

window.addEventListener('hashchange', () => {
  if (location.hash.startsWith('#d=')) {
    const decoded = model.decode(location.hash.slice(3));
    if (decoded) applyState(decoded, { pushUndo: false, fixNotes: [] });
  }
});

// Boot sequence
view = initView();
renderViewTabs(settledPick());
renderLooks();
if (view && room.views?.[activeViewKey]) {
  view.setView(room.views[activeViewKey], true);
}
applyState(state, { pushUndo: false, fixNotes: [] });
