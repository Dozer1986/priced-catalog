// Room Designer UI: one RoomDoc per room, saved and synced through the tracker's PouchDB.
// Geometry and tape-length conversion live in geometry.ts; types are in ui.d.ts.
import { formatRoomLength, parseRoomLength, placeOpening, roomAreaSqFt, wallPath } from './geometry';
import { prepareFile } from '../tracker/reader';

let store, rooms = [], jobs = [], tab = 'existing', saving = 0, stale = false;
let queue = Promise.resolve();
let currentId = localStorage.getItem('room-design-current') || '';
const photoUrls = new Map();
const room = () => rooms.find((item) => item._id === currentId);
const today = () => new Date().toLocaleDateString('en-CA');
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const setCurrent = (id) => { currentId = id; localStorage.setItem('room-design-current', id); };
const id = () => crypto.randomUUID();

function track(job) {
  saving++;
  queue = queue.then(job).catch((error) => alert(`Not saved: ${error.message}`)).finally(() => {
    if (--saving === 0 && stale) { stale = false; store.refresh(); }
  });
}

/** Applies an edit locally, then reapplies it to the freshest saved revision. */
function edit(change, full = true) {
  const current = room();
  if (!current) return;
  change(current);
  full ? render() : renderRoomList();
  track(() => store.save(current._id, (fresh) => {
    if (!fresh) return undefined;
    const next = structuredClone(fresh);
    change(next);
    return next;
  }));
}

function newRoom() {
  const name = prompt('Room name', 'New room');
  if (!name) return;
  const createdAt = new Date().toISOString();
  const doc = {
    _id: `room:${id()}`, type: 'room', jobId: '', name, site: '', date: today(),
    existing: { walls: [], openings: [], ceiling: { kind: 'drywall', height: 96 }, floorKind: '', points: [] },
    proposed: null, inspiration: [], requirements: [], decisions: [], design: null, createdAt,
  };
  rooms.push(doc); setCurrent(doc._id); tab = 'existing'; render();
  track(() => store.save(doc._id, () => doc));
}

function deleteRoom() {
  const current = room();
  if (!current || !confirm(`Delete "${current.name}" on every device?`)) return;
  rooms = rooms.filter((item) => item !== current);
  setCurrent(rooms[0]?._id || ''); render();
  track(() => store.remove(current._id));
}

function set(path, value) {
  const keys = path.split('.');
  const last = keys.pop();
  edit((doc) => {
    let target = doc;
    for (const key of keys) target = target[key];
    target[last] = value;
  }, false);
}

function setLength(path, value) {
  const inches = parseRoomLength(value);
  if (inches == null || Number.isNaN(inches) || inches < 0) {
    alert('Enter a length like 12\' 0" or 3\' 6-1/2".');
    render();
    return;
  }
  set(path, inches);
  render();
}

function addWall() {
  edit((doc) => doc.existing.walls.push({ id: id(), length: 0, turn: 'right', kind: 'stud', note: '' }));
}

function deleteWall(index) {
  const wall = room().existing.walls[index];
  if (!wall || !confirm(`Delete wall ${index + 1} and anything placed on it?`)) return;
  edit((doc) => {
    doc.existing.walls.splice(index, 1);
    doc.existing.openings = doc.existing.openings.filter((opening) => opening.wallId !== wall.id);
    doc.existing.points = doc.existing.points.filter((point) => point.wallId !== wall.id);
  });
}

function addOpening(wallId) {
  edit((doc) => doc.existing.openings.push({ id: id(), wallId, kind: 'door', offset: 0, width: 36, height: 80, swing: 'left-in' }));
}

function deleteOpening(index) { edit((doc) => doc.existing.openings.splice(index, 1)); }

function addPoint(wallId) {
  edit((doc) => doc.existing.points.push({ id: id(), kind: 'outlet', surface: 'wall', wallId, offset: 0, height: 16, note: '' }));
}

function deletePoint(index) { edit((doc) => doc.existing.points.splice(index, 1)); }
function addRequirement() { edit((doc) => doc.requirements.push('')); }
function deleteRequirement(index) { edit((doc) => doc.requirements.splice(index, 1)); }

async function addPhoto(input) {
  const picked = input.files?.[0];
  input.value = '';
  if (!picked) return;
  const status = document.getElementById('photo-status');
  if (status) status.textContent = 'Preparing photo…';
  try {
    const prepared = await prepareFile(picked);
    const photoId = id();
    const attachmentName = `inspiration-${photoId}.${prepared.ext}`;
    const tag = document.getElementById('new-photo-tag')?.value || 'design';
    const note = document.getElementById('new-photo-note')?.value || '';
    const referenceOnly = !!document.getElementById('new-photo-reference')?.checked;
    edit((doc) => {
      doc.inspiration.push({ id: photoId, attachmentName, tag, note, referenceOnly, addedAt: new Date().toISOString() });
      doc._attachments = { ...(doc._attachments || {}), [attachmentName]: { content_type: prepared.blob.type, data: prepared.blob } };
    });
  } catch (error) {
    alert(`Photo not added: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (status) status.textContent = '';
  }
}

function deletePhoto(index) {
  const photo = room()?.inspiration[index];
  if (!photo || !confirm('Delete this inspiration photo?')) return;
  edit((doc) => {
    doc.inspiration.splice(index, 1);
    if (doc._attachments) {
      const attachments = { ...doc._attachments };
      delete attachments[photo.attachmentName];
      doc._attachments = attachments;
    }
  });
  const url = photoUrls.get(photo.attachmentName);
  if (url) URL.revokeObjectURL(url);
  photoUrls.delete(photo.attachmentName);
}

const textInput = (path, value, extra = '') => `<input ${extra} value="${esc(value)}" onchange="set('${path}', this.value)">`;
const lengthInput = (path, value) => `<input inputmode="decimal" value="${esc(formatRoomLength(value))}" onchange="setLength('${path}', this.value)">`;
const option = (value, current, label = value) => `<option value="${esc(value)}" ${value === current ? 'selected' : ''}>${esc(label)}</option>`;

function jobSection(doc) {
  const choices = jobs.filter((job) => job.status === 'open' || job._id === doc.jobId)
    .map((job) => option(job._id, doc.jobId, job.customer ? `${job.customer}: ${job.name}` : job.name)).join('');
  return `<section><h2>Room</h2><div class="grid desktop-3">
    <label>Name ${textInput('name', doc.name)}</label>
    <label>Site ${textInput('site', doc.site)}</label>
    <label>Date <input type="date" value="${esc(doc.date)}" onchange="set('date', this.value)"></label>
    <label class="wide">KAMO Services job <select onchange="set('jobId', this.value)"><option value="">Not linked</option>${choices}</select></label>
  </div></section>`;
}

function wallCard(doc, wall, wallIndex) {
  const openings = doc.existing.openings.map((opening, index) => ({ opening, index })).filter(({ opening }) => opening.wallId === wall.id);
  const points = doc.existing.points.map((point, index) => ({ point, index })).filter(({ point }) => point.wallId === wall.id);
  return `<div class="card"><div class="row-title"><h3>Wall ${wallIndex + 1}</h3><button class="del" onclick="deleteWall(${wallIndex})">Delete wall</button></div>
    <div class="grid desktop-3">
      <label>Length ${lengthInput(`existing.walls.${wallIndex}.length`, wall.length)}</label>
      <label>Then turn <select onchange="set('existing.walls.${wallIndex}.turn', this.value); render()">${option('right', wall.turn, 'Right 90°')}${option('left', wall.turn, 'Left 90°')}</select></label>
      <label>Construction <select onchange="set('existing.walls.${wallIndex}.kind', this.value)">${option('stud', wall.kind)}${option('block', wall.kind)}${option('stair', wall.kind)}</select></label>
      <label class="wide">Note ${textInput(`existing.walls.${wallIndex}.note`, wall.note)}</label>
    </div>
    ${openings.map(({ opening, index }) => openingEditor(opening, index)).join('')}
    ${points.map(({ point, index }) => pointEditor(point, index)).join('')}
    <div class="actions"><button onclick="addOpening('${esc(wall.id)}')">+ Opening</button><button onclick="addPoint('${esc(wall.id)}')">+ Outlet, switch, or light</button></div>
  </div>`;
}

function openingEditor(opening, index) {
  const swing = opening.kind === 'door' ? `<label>Door swing <select onchange="set('existing.openings.${index}.swing', this.value)">
    ${option('left-in', opening.swing, 'Left, swings in')}${option('right-in', opening.swing, 'Right, swings in')}${option('left-out', opening.swing, 'Left, swings out')}${option('right-out', opening.swing, 'Right, swings out')}</select></label>` : '';
  return `<div class="card"><div class="row-title"><strong>Opening</strong><button class="del" onclick="deleteOpening(${index})">Delete</button></div><div class="grid desktop-3">
    <label>Kind <select onchange="set('existing.openings.${index}.kind', this.value)">${option('door', opening.kind)}${option('closet', opening.kind)}${option('window', opening.kind)}${option('pass-through', opening.kind, 'pass-through')}</select></label>
    <label>From wall start ${lengthInput(`existing.openings.${index}.offset`, opening.offset)}</label>
    <label>Width ${lengthInput(`existing.openings.${index}.width`, opening.width)}</label>
    <label>Height ${lengthInput(`existing.openings.${index}.height`, opening.height)}</label>${swing}
  </div></div>`;
}

function pointEditor(point, index) {
  return `<div class="card"><div class="row-title"><strong>Wall point</strong><button class="del" onclick="deletePoint(${index})">Delete</button></div><div class="grid desktop-3">
    <label>Kind <select onchange="set('existing.points.${index}.kind', this.value)">${option('outlet', point.kind)}${option('switch', point.kind)}${option('light', point.kind)}</select></label>
    <label>From wall start ${lengthInput(`existing.points.${index}.offset`, point.offset)}</label>
    <label>Height ${lengthInput(`existing.points.${index}.height`, point.height)}</label>
    <label class="wide">Note ${textInput(`existing.points.${index}.note`, point.note)}</label>
  </div></div>`;
}

function floorPlan(doc) {
  const walls = doc.existing.walls;
  if (!walls.length) return '<p class="muted">Add walls to see the floor plan.</p>';
  const points = wallPath(walls);
  const xs = points.map((point) => point[0]), ys = points.map((point) => point[1]);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const pad = Math.max(30, Math.max(maxX - minX, maxY - minY) * 0.18);
  const width = Math.max(120, maxX - minX + pad * 2), height = Math.max(120, maxY - minY + pad * 2);
  const closed = Math.hypot(points.at(-1)[0] - points[0][0], points.at(-1)[1] - points[0][1]) < 0.5;
  const polygon = closed ? `<polygon points="${points.map((p) => p.join(',')).join(' ')}" fill="#00e5a012"/>` : '';
  const lines = walls.map((wall, index) => {
    const a = points[index], b = points[index + 1];
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    const length = Math.max(1, wall.length), nx = -((b[1] - a[1]) / length) * 13, ny = ((b[0] - a[0]) / length) * 13;
    return `<line x1="${a[0]}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}" stroke="#b0bec5" stroke-width="4"/>
      <text x="${mx + nx}" y="${my + ny}" text-anchor="middle" dominant-baseline="middle" font-size="10">${esc(formatRoomLength(wall.length))}</text>`;
  }).join('');
  const openings = doc.existing.openings.flatMap((opening) => {
    try {
      const segment = placeOpening(walls, opening);
      const wall = walls.find((item) => item.id === opening.wallId);
      const invalid = !wall || opening.offset < 0 || opening.offset + opening.width > wall.length;
      return [`<line x1="${segment.start[0]}" y1="${segment.start[1]}" x2="${segment.end[0]}" y2="${segment.end[1]}" stroke="var(--paper)" stroke-width="7"/>
        <line x1="${segment.start[0]}" y1="${segment.start[1]}" x2="${segment.end[0]}" y2="${segment.end[1]}" stroke="${invalid ? '#ff6b6b' : '#00e5a0'}" stroke-width="3" stroke-dasharray="5 3"/>`];
    } catch { return []; }
  }).join('');
  const pointMarks = doc.existing.points.flatMap((point) => {
    try {
      const placed = placeOpening(walls, { wallId: point.wallId, offset: point.offset || 0, width: 0 });
      return [`<circle cx="${placed.start[0]}" cy="${placed.start[1]}" r="5" fill="#ffd166"><title>${esc(point.kind)}</title></circle>`];
    } catch { return []; }
  }).join('');
  const area = closed ? `${roomAreaSqFt(walls).toFixed(1)} sq ft` : 'Open wall path';
  return `<p class="muted">${area} · dashed green lines are openings · yellow dots are wall points</p>
    <svg viewBox="${minX - pad} ${minY - pad} ${width} ${height}" aria-label="Floor-plan preview">${polygon}${lines}${openings}${pointMarks}</svg>`;
}

function existingScreen(doc) {
  const ceiling = doc.existing.ceiling;
  return `${jobSection(doc)}<section><h2>Floor plan</h2>${floorPlan(doc)}</section>
    <section><h2>Walls, in order</h2><p class="muted">Start at one corner and work around the room. Enter each wall, then the direction you turn.</p>
      ${doc.existing.walls.map((wall, index) => wallCard(doc, wall, index)).join('')}
      <button class="primary" onclick="addWall()">+ Add wall</button>
    </section>
    <section><h2>Ceiling and floor</h2><div class="grid desktop-3">
      <label>Ceiling kind <select onchange="set('existing.ceiling.kind', this.value); render()">${option('drop', ceiling.kind)}${option('drywall', ceiling.kind)}${option('sloped', ceiling.kind)}</select></label>
      ${ceiling.kind === 'sloped'
        ? `<label>Low height ${lengthInput('existing.ceiling.lowHeight', ceiling.lowHeight ?? ceiling.height)}</label><label>High height ${lengthInput('existing.ceiling.highHeight', ceiling.highHeight ?? ceiling.height)}</label>`
        : `<label>Ceiling height ${lengthInput('existing.ceiling.height', ceiling.height)}</label>`}
      <label class="wide">Floor kind ${textInput('existing.floorKind', doc.existing.floorKind, 'placeholder="For example: concrete, carpet, hardwood"')}</label>
    </div></section>`;
}

function inspirationScreen(doc) {
  return `${jobSection(doc)}<section><h2>Add inspiration</h2><div class="grid">
    <label>Tag <select id="new-photo-tag">${option('design', 'design')}${option('furniture', '')}${option('color', '')}${option('material', '')}${option('other', '')}</select></label>
    <label class="wide">Note <input id="new-photo-note" placeholder="What should we notice in this photo?"></label>
    <label class="wide"><input id="new-photo-reference" type="checkbox"> Reference only; do not copy this literally</label>
  </div><div class="actions">
    <label style="margin:0"><span class="primary" style="display:inline-block;padding:9px 12px;border-radius:5px;cursor:pointer">Choose photo</span><input type="file" accept="image/*" hidden onchange="addPhoto(this)"></label>
    <label style="margin:0"><span style="display:inline-block;padding:8px 11px;border:1px solid var(--rule);border-radius:5px;cursor:pointer">Take photo</span><input type="file" accept="image/*" capture="environment" hidden onchange="addPhoto(this)"></label>
    <span id="photo-status" class="muted"></span>
  </div></section>
  <section><h2>Inspiration board</h2>${doc.inspiration.length ? `<div class="photos">${doc.inspiration.map(photoCard).join('')}</div>` : '<p class="muted">No inspiration photos yet.</p>'}</section>`;
}

function photoCard(photo, index) {
  return `<div class="photo"><img data-attachment="${esc(photo.attachmentName)}" alt="Inspiration photo">
    <label>Tag <select onchange="set('inspiration.${index}.tag', this.value)">${option('design', photo.tag)}${option('furniture', photo.tag)}${option('color', photo.tag)}${option('material', photo.tag)}${option('other', photo.tag)}</select></label>
    <label>Note <textarea rows="2" onchange="set('inspiration.${index}.note', this.value)">${esc(photo.note)}</textarea></label>
    <label><input type="checkbox" ${photo.referenceOnly ? 'checked' : ''} onchange="set('inspiration.${index}.referenceOnly', this.checked)"> Reference only</label>
    <button class="del" onclick="deletePhoto(${index})">Delete photo</button></div>`;
}

async function loadThumbnails() {
  const current = room();
  if (!current) return;
  for (const image of document.querySelectorAll('img[data-attachment]')) {
    const name = image.dataset.attachment;
    try {
      let url = photoUrls.get(name);
      if (!url) {
        const blob = await store.getAttachment(current._id, name);
        url = URL.createObjectURL(blob);
        photoUrls.set(name, url);
      }
      if (image.isConnected) image.src = url;
    } catch {
      image.alt = 'Photo unavailable on this device';
    }
  }
}

function requirementsScreen(doc) {
  return `${jobSection(doc)}<section><h2>Requirements</h2><p class="muted">Write one must-have or constraint per line.</p>
    ${doc.requirements.map((requirement, index) => `<div class="card"><div class="row-title"><label style="flex:1;margin:0">Requirement ${index + 1}${textInput(`requirements.${index}`, requirement, 'placeholder="For example: conference table for 4-6"')}</label><button class="del" onclick="deleteRequirement(${index})">Delete</button></div></div>`).join('')}
    <button class="primary" onclick="addRequirement()">+ Add requirement</button></section>`;
}

function renderRoomList() {
  document.getElementById('rooms').innerHTML = rooms.length
    ? rooms.map((item) => `<option value="${esc(item._id)}" ${item._id === currentId ? 'selected' : ''}>${esc(item.name)}</option>`).join('')
    : '<option>No rooms yet</option>';
}

function render() {
  if (!room() && rooms.length) setCurrent(rooms[0]._id);
  renderRoomList();
  document.querySelectorAll('.tabs button').forEach((button) => button.classList.toggle('on', button.dataset.tab === tab));
  document.querySelectorAll('.need-room').forEach((button) => { button.disabled = !room(); });
  const current = room();
  document.getElementById('app').innerHTML = current
    ? { existing: existingScreen, inspiration: inspirationScreen, requirements: requirementsScreen }[tab](current)
    : '<section><h2>No rooms yet</h2><p>Tap New room to start one.</p></section>';
  if (tab === 'inspiration') void loadThumbnails();
}

/** Called on load and whenever this device or sync changes the database. */
export function update(nextRooms, nextJobs) {
  if (saving) { stale = true; return; }
  rooms = nextRooms.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  jobs = nextJobs;
  if (document.activeElement?.matches('input, select, textarea')) stale = true;
  else render();
}

export function start(nextStore) {
  store = nextStore;
  Object.assign(window, { newRoom, deleteRoom, set, setLength, addWall, deleteWall, addOpening, deleteOpening, addPoint, deletePoint, addPhoto, deletePhoto, addRequirement, deleteRequirement, render });
  document.getElementById('rooms').onchange = (event) => { setCurrent(event.target.value); render(); };
  document.querySelectorAll('.tabs button').forEach((button) => { button.onclick = () => { tab = button.dataset.tab; render(); }; });
  document.addEventListener('focusout', () => setTimeout(() => {
    if (stale && saving === 0 && !document.activeElement?.matches('input, select, textarea')) { stale = false; store.refresh(); }
  }));
  store.onSyncStatus((status) => { document.getElementById('sync').textContent = status; });
}
