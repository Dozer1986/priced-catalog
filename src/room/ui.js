// Room Designer UI: one RoomDoc per room, saved and synced through the tracker's PouchDB.
// Geometry and tape-length conversion live in geometry.ts; types are in ui.d.ts.
import { formatRoomLength, parseRoomLength, placeOpening, roomAreaSqFt, wallPath } from './geometry';
import { ROOM_CATALOG, catalogItem } from './catalog';
import { checkPlan, normalizeDesignPlan, placeCatalogItem, planWallSegments, rotatePlacement, snapInches } from './design';
import { prepareFile } from '../tracker/reader';
import { appendDecision, designPlacements, svgImageSrc } from './claude';
import { mountStudio, syncStudioRoom, unmountStudio } from './studio';

let store, rooms = [], jobs = [], quotes = [], tab = 'existing', saving = 0, stale = false;
let queue = Promise.resolve();
let currentId = localStorage.getItem('room-design-current') || '';
const photoUrls = new Map();
const undoStacks = new Map();
let designTool = 'select', selectedDesignId = '', designView = null, designViewRoom = '', dragState = null;
const designPointers = new Map();
let roomQuestions = [], questionsRoom = '', questionsBusy = false, designBusy = false, quoteBusy = false;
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
  document.getElementById('plan').innerHTML = floorPlan(room()); // only the plan: the next field may have the focus already
}

function pushUndo(plan) {
  const stack = undoStacks.get(currentId) || [];
  stack.push(structuredClone(plan));
  if (stack.length > 20) stack.shift();
  undoStacks.set(currentId, stack);
}

function editProposed(change, remember = true) {
  const current = room();
  if (!current?.proposed) return;
  if (remember) pushUndo(current.proposed);
  edit((doc) => {
    if (!doc.proposed) return;
    const proposed = normalizeDesignPlan(doc.proposed);
    change(proposed);
    doc.proposed = proposed;
  });
}

function startProposed() {
  const current = room();
  if (!current) return;
  undoStacks.set(current._id, []);
  selectedDesignId = '';
  designView = null;
  edit((doc) => { doc.proposed = normalizeDesignPlan(doc.existing); });
}

function undoDesign() {
  const stack = undoStacks.get(currentId);
  const previous = stack?.pop();
  if (!previous) return;
  selectedDesignId = '';
  edit((doc) => { doc.proposed = previous; });
}

function setDesignTool(tool) {
  designTool = tool;
  selectedDesignId = '';
  render();
}

function selectedItem(plan) { return plan.items.find((item) => item.id === selectedDesignId); }
function selectedWall(plan) { return plan.walls.find((wall) => wall.id === selectedDesignId); }
function selectedOpening(plan) { return plan.openings.find((opening) => opening.id === selectedDesignId); }

function rotateSelected() {
  editProposed((plan) => {
    const index = plan.items.findIndex((item) => item.id === selectedDesignId);
    if (index >= 0) plan.items[index] = rotatePlacement(plan.items[index]);
  });
}

function deleteSelected() {
  editProposed((plan) => {
    plan.items = plan.items.filter((item) => item.id !== selectedDesignId);
    plan.flooringAreas = plan.flooringAreas.filter((area) => area.id !== selectedDesignId);
    const wall = plan.walls.find((candidate) => candidate.id === selectedDesignId);
    if (wall?.status === 'new') plan.walls = plan.walls.filter((candidate) => candidate.id !== selectedDesignId);
  });
  selectedDesignId = '';
}

function setSelectedItemSize(field, value) {
  const inches = parseRoomLength(value);
  if (inches == null || Number.isNaN(inches) || inches <= 0) {
    alert('Enter a positive length like 3\' 6".'); render(); return;
  }
  editProposed((plan) => {
    const item = selectedItem(plan);
    if (item) item[field] = inches;
  });
}

function setSelectedWallLength(value) {
  const inches = parseRoomLength(value);
  if (inches == null || Number.isNaN(inches) || inches <= 0) {
    alert('Enter a positive wall length.'); render(); return;
  }
  editProposed((plan) => {
    const wall = selectedWall(plan);
    if (!wall?.start || !wall.end) return;
    const dx = wall.end[0] - wall.start[0], dy = wall.end[1] - wall.start[1];
    const length = Math.hypot(dx, dy) || 1;
    wall.length = inches;
    wall.end = [snapInches(wall.start[0] + dx / length * inches), snapInches(wall.start[1] + dy / length * inches)];
  });
}

function setSelectedOpeningOffset(value) {
  const inches = parseRoomLength(value);
  if (inches == null || Number.isNaN(inches)) {
    alert('Enter a wall offset.'); render(); return;
  }
  editProposed((plan) => {
    const opening = selectedOpening(plan);
    const wall = opening && plan.walls.find((candidate) => candidate.id === opening.wallId);
    if (opening && wall) opening.offset = Math.max(0, Math.min(snapInches(inches), wall.length - opening.width));
  });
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

async function askClaude() {
  const current = room();
  if (!current || questionsBusy) return;
  questionsBusy = true;
  render();
  try {
    const questions = await store.askQuestions(current);
    if (room()?._id === current._id) {
      roomQuestions = questions;
      questionsRoom = current._id;
    }
  } catch (error) {
    alert(`Questions not generated: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    questionsBusy = false;
    render();
  }
}

function answerQuestion(questionIndex, choiceIndex) {
  if (questionsRoom !== currentId) return;
  const question = roomQuestions[questionIndex];
  if (!question) return;
  const answer = choiceIndex >= 0
    ? question.choices[choiceIndex]
    : document.getElementById(`other-answer-${questionIndex}`)?.value.trim();
  if (!answer) {
    alert('Enter an answer first.');
    return;
  }
  roomQuestions.splice(questionIndex, 1);
  edit((doc) => { doc.decisions = appendDecision(doc, question.question, answer, today()).decisions; });
}

async function generateClaudeDesign() {
  const current = room();
  if (!current?.proposed || designBusy) return;
  designBusy = true;
  render();
  try {
    const generated = await store.generateDesign(current);
    if (room()?._id === current._id) {
      edit((doc) => { doc.design = { model: generated.model, date: new Date().toISOString(), ...generated.design }; });
    }
  } catch (error) {
    alert(`Design not generated: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    designBusy = false;
    render();
  }
}

function copyClaudePlacements() {
  const current = room();
  if (!current?.proposed || !current.design) return;
  const { items } = designPlacements(current.design.placements);
  editProposed((plan) => { plan.items = structuredClone(items); });
}

async function makeQuote() {
  const current = room();
  if (!current?.design || quoteBusy) return;
  if (!current.jobId || !jobs.some((job) => job._id === current.jobId)) {
    alert('Link a KAMO Services job to this room first.');
    return;
  }
  quoteBusy = true;
  render();
  try {
    const quote = await store.makeQuote(current);
    if (!quotes.some((item) => item._id === quote._id)) quotes = [...quotes, quote];
  } catch (error) {
    alert(`Quote not created: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    quoteBusy = false;
    render();
  }
}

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
const lengthInput = (path, value) => `<input value="${esc(formatRoomLength(value))}" onchange="setLength('${path}', this.value)">`;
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
  return `${jobSection(doc)}<section><h2>Floor plan</h2><div id="plan">${floorPlan(doc)}</div></section>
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
  if (questionsRoom !== doc._id) roomQuestions = [];
  const questionCards = roomQuestions.map((question, questionIndex) => `<div class="card question"><h3>${esc(question.question)}</h3><p class="muted">${esc(question.why)}</p>
    <div class="actions">${question.choices.map((choice, choiceIndex) => `<button onclick="answerQuestion(${questionIndex}, ${choiceIndex})">${esc(choice)}</button>`).join('')}</div>
    ${question.allowOther ? `<div class="other-answer"><input id="other-answer-${questionIndex}" placeholder="Other answer"><button onclick="answerQuestion(${questionIndex}, -1)">Save other</button></div>` : ''}</div>`).join('');
  const decisions = doc.decisions.length
    ? doc.decisions.map((decision) => `<div class="card"><strong>${esc(decision.question)}</strong><p>${esc(decision.answer)}</p><span class="muted">${esc(decision.date)}</span></div>`).join('')
    : '<p class="muted">No decisions recorded yet.</p>';
  return `${jobSection(doc)}<section><h2>Requirements</h2><p class="muted">Write one must-have or constraint per line.</p>
    ${doc.requirements.map((requirement, index) => `<div class="card"><div class="row-title"><label style="flex:1;margin:0">Requirement ${index + 1}${textInput(`requirements.${index}`, requirement, 'placeholder="For example: conference table for 4-6"')}</label><button class="del" onclick="deleteRequirement(${index})">Delete</button></div></div>`).join('')}
    <button class="primary" onclick="addRequirement()">+ Add requirement</button></section>
    <section><div class="row-title"><div><h2>Design questions</h2><p class="muted">Claude uses the room, requirements, earlier decisions, and inspiration photos.</p></div><button class="primary" onclick="askClaude()" ${questionsBusy ? 'disabled' : ''}>Ask Claude</button></div>
      ${questionsBusy ? '<p class="progress">Choosing the next questions…</p>' : questionCards || '<p class="muted">Ask Claude when the room details are ready.</p>'}</section>
    <section><h2>Decisions</h2>${decisions}</section>`;
}

function designBounds(plan) {
  const basePoints = wallPath(plan.walls.filter((wall) => !wall.start || !wall.end));
  const points = [...basePoints];
  for (const wall of plan.walls) if (wall.start && wall.end) points.push(wall.start, wall.end);
  for (const item of plan.items) points.push([item.x, item.y], [item.x + item.width, item.y + item.depth]);
  for (const area of plan.flooringAreas) points.push([area.x, area.y], [area.x + area.width, area.y + area.depth]);
  const xs = points.map((point) => point[0]), ys = points.map((point) => point[1]);
  const minX = Math.min(0, ...xs), maxX = Math.max(120, ...xs), minY = Math.min(0, ...ys), maxY = Math.max(120, ...ys);
  const pad = Math.max(24, Math.max(maxX - minX, maxY - minY) * 0.12);
  return { x: minX - pad, y: minY - pad, width: maxX - minX + pad * 2, height: maxY - minY + pad * 2 };
}

function ensureDesignView(plan) {
  const bounds = designBounds(plan);
  if (!designView || designViewRoom !== currentId) {
    designView = bounds;
    designViewRoom = currentId;
  }
  return bounds;
}

function designSvg(plan, warnings, readOnly = false) {
  const view = readOnly ? designBounds(plan) : (ensureDesignView(plan), designView);
  const badItems = new Set(warnings.flatMap((warning) => warning.itemIds));
  const badWalls = new Set(warnings.flatMap((warning) => warning.wallIds || []));
  const floors = plan.flooringAreas.map((area) => `<g ${readOnly ? '' : `data-floor="${esc(area.id)}" onclick="selectDesign('${esc(area.id)}')"`}>
    <rect x="${area.x}" y="${area.y}" width="${area.width}" height="${area.depth}" fill="${area.catalogId === 'carpet-area' ? '#927c5b44' : '#b9855244'}" stroke="#b0bec5" stroke-width="1" stroke-dasharray="3 2"/>
    <text x="${area.x + 3}" y="${area.y + 10}" font-size="8">${esc(catalogItem(area.catalogId).name)}</text></g>`).join('');
  const walls = planWallSegments(plan.walls).map(({ wall, start, end }) => {
    const removed = wall.status === 'removed', selected = !readOnly && wall.id === selectedDesignId;
    const color = badWalls.has(wall.id) ? '#ff6b6b' : wall.status === 'new' ? '#00e5a0' : '#b0bec5';
    return `<line data-wall="${esc(wall.id)}" x1="${start[0]}" y1="${start[1]}" x2="${end[0]}" y2="${end[1]}" stroke="${color}" stroke-width="${selected ? 7 : 4}" ${removed ? 'stroke-dasharray="8 5" opacity=".65"' : ''}><title>${removed ? 'Removed wall' : wall.status === 'new' ? 'New stud wall' : 'Wall'} · ${esc(formatRoomLength(wall.length))}</title></line>`;
  }).join('');
  const baseWalls = plan.walls.filter((wall) => !wall.start || !wall.end);
  const openings = plan.openings.flatMap((opening) => {
    try {
      const segment = placeOpening(baseWalls, opening);
      return [`<g data-opening="${esc(opening.id)}"><line x1="${segment.start[0]}" y1="${segment.start[1]}" x2="${segment.end[0]}" y2="${segment.end[1]}" stroke="var(--paper)" stroke-width="9"/>
        <line x1="${segment.start[0]}" y1="${segment.start[1]}" x2="${segment.end[0]}" y2="${segment.end[1]}" stroke="${opening.id === selectedDesignId ? '#ffd166' : '#00e5a0'}" stroke-width="4" stroke-dasharray="5 3"><title>${esc(opening.kind)} · drag along wall</title></line></g>`];
    } catch { return []; }
  }).join('');
  const items = plan.items.map((item) => {
    const selected = !readOnly && item.id === selectedDesignId, bad = badItems.has(item.id);
    return `<g ${readOnly ? '' : `data-item="${esc(item.id)}" style="cursor:move"`}><rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.depth}" rx="2" fill="${selected ? '#00e5a055' : '#5a6a7e66'}" stroke="${bad ? '#ff6b6b' : selected ? '#00e5a0' : '#e8edf2'}" stroke-width="${bad || selected ? 3 : 1.5}"/>
      <text x="${item.x + item.width / 2}" y="${item.y + item.depth / 2}" text-anchor="middle" dominant-baseline="middle" font-size="8" style="pointer-events:none">${esc(item.name)}</text></g>`;
  }).join('');
  const controls = readOnly ? '' : 'onpointerdown="designPointerDown(event)" onpointermove="designPointerMove(event)" onpointerup="designPointerUp(event)" onpointercancel="designPointerUp(event)" onwheel="designWheel(event)"';
  return `<svg id="${readOnly ? 'claude-plan-svg' : 'design-svg'}" class="design-svg${readOnly ? ' read-only' : ''}" viewBox="${view.x} ${view.y} ${view.width} ${view.height}" aria-label="${readOnly ? "Claude's plan" : 'Proposed floor-plan editor'}" ${controls}>
    <rect data-canvas="true" x="-10000" y="-10000" width="20000" height="20000" fill="var(--paper)"/>${floors}${walls}${openings}${items}<line id="design-draft" visibility="hidden" stroke="#ffd166" stroke-width="2" stroke-dasharray="5 3"/><rect id="floor-draft" visibility="hidden" fill="#ffd16622" stroke="#ffd166" stroke-width="2" stroke-dasharray="5 3"/></svg>`;
}

const list = (items) => items.length ? `<ul>${items.map((item) => `<li>${esc(item)}</li>`).join('')}</ul>` : '<p class="muted">None.</p>';

function generatedDesign(doc) {
  const design = doc.design;
  if (!design || !doc.proposed) return '';
  const plan = normalizeDesignPlan(doc.proposed);
  const { items, unplaced } = designPlacements(design.placements);
  plan.items = items;
  const elevations = design.elevations.map((elevation) => `<div class="elevation"><h3>Wall ${elevation.wall + 1}</h3><img alt="Wall ${elevation.wall + 1} elevation" src="${svgImageSrc(elevation.svg)}"></div>`).join('');
  const jobQuotes = doc.jobId
    ? quotes.filter((quote) => quote.jobId === doc.jobId).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    : [];
  const quoteLinks = jobQuotes.length
    ? `<p class="muted">Quotes for this job: ${jobQuotes.map((quote) => `<a href="tracker.html#/quote/${esc(quote._id)}">${esc(quote.number)} (${esc(quote.status)})</a>`).join(' · ')}</p>`
    : '';
  return `<section><div class="row-title"><div><h2>Claude's design</h2><p class="muted">${esc(design.model)} · ${esc(new Date(design.date).toLocaleString())}</p></div><button class="primary" onclick="makeQuote()" ${quoteBusy ? 'disabled' : ''}>${quoteBusy ? 'Making quote…' : 'Make quote'}</button></div>
    ${quoteLinks}
    <h3>Concept</h3><p>${esc(design.concept)}</p>
    <h3>Zones</h3>${design.zones.length ? `<ul>${design.zones.map((zone) => `<li><strong>${esc(zone.name)}:</strong> ${esc(zone.purpose)}</li>`).join('')}</ul>` : '<p class="muted">None.</p>'}</section>
    <section><div class="row-title"><h2>Claude's plan</h2><button onclick="copyClaudePlacements()">Copy placements into proposed</button></div>${designSvg(plan, [], true)}${unplaced.length ? `<p class="muted">Not placed (not a catalog furniture item): ${esc(unplaced.join(', '))}</p>` : ''}</section>
    <section><h2>Wall elevations</h2>${elevations || '<p class="muted">None.</p>'}</section>
    <section><h2>Lighting</h2><h3>Fixtures</h3>${list(design.lighting.fixtures.map((fixture) => `${fixture.catalogId || fixture.name || 'Fixture'} at ${fixture.x}, ${fixture.y} in: ${fixture.note}`))}<h3>Scenes</h3>${list(design.lighting.scenes.map((scene) => `${scene.name}: ${scene.settings}`))}</section>
    <section><h2>Electrical</h2>${list(design.electrical)}</section>
    <section><h2>Finishes</h2>${list(design.finishes.map((finish) => `${finish.area}: ${finish.material}, ${finish.color}. ${finish.note}`))}</section>
    <section><h2>Parts</h2>${list(design.parts.map((part) => `${part.qty} ${part.unit} ${part.item}${part.note ? `. ${part.note}` : ''}`))}</section>
    <section><h2>Labor</h2>${list(design.labor.map((labor) => `${labor.task}: ${labor.hours} hours`))}</section>
    <section><h2>Open questions</h2>${list(design.openQuestions)}</section>`;
}

function catalogPanel() {
  const categories = ['furniture', 'built-in', 'electronics', 'lighting', 'electrical', 'flooring'];
  return `<aside class="catalog"><h2>Item catalog</h2>${categories.map((category) => `<h3>${esc(category)}</h3>${ROOM_CATALOG.filter((item) => item.category === category).map((item) => {
    const tool = item.category === 'flooring' ? `floor:${item.id}` : `place:${item.id}`;
    return `<button class="${designTool === tool ? 'on' : ''}" onclick="setDesignTool('${tool}')">${esc(item.name)}<br><span class="muted">${esc(formatRoomLength(item.size.width))} × ${esc(formatRoomLength(item.size.depth))}</span></button>`;
  }).join('')}`).join('')}</aside>`;
}

function designSelectionEditor(plan) {
  const item = selectedItem(plan);
  if (item) return `<section><div class="row-title"><h2>Selected item</h2><button class="del" onclick="deleteSelected()">Delete</button></div><p>${esc(item.name)}</p><div class="grid desktop-3">
    <label>Width <input value="${esc(formatRoomLength(item.width))}" onchange="setSelectedItemSize('width', this.value)"></label>
    <label>Depth <input value="${esc(formatRoomLength(item.depth))}" onchange="setSelectedItemSize('depth', this.value)"></label>
    <label>Height <input value="${esc(formatRoomLength(item.height))}" onchange="setSelectedItemSize('height', this.value)"></label></div>
    <button onclick="rotateSelected()">Rotate 90°</button></section>`;
  const wall = selectedWall(plan);
  if (wall?.status === 'new') return `<section><div class="row-title"><h2>New stud wall</h2><button class="del" onclick="deleteSelected()">Delete</button></div>
    <label>Length <input value="${esc(formatRoomLength(wall.length))}" onchange="setSelectedWallLength(this.value)"></label></section>`;
  const opening = selectedOpening(plan);
  if (opening) return `<section><h2>Selected opening</h2><label>From wall start <input value="${esc(formatRoomLength(opening.offset))}" onchange="setSelectedOpeningOffset(this.value)"></label></section>`;
  const floor = plan.flooringAreas.find((area) => area.id === selectedDesignId);
  if (floor) return `<section><div class="row-title"><h2>${esc(catalogItem(floor.catalogId).name)}</h2><button class="del" onclick="deleteSelected()">Delete</button></div><p class="muted">${esc(formatRoomLength(floor.width))} × ${esc(formatRoomLength(floor.depth))}</p></section>`;
  return '';
}

function designScreen(doc) {
  if (!doc.proposed) return `${jobSection(doc)}<section><h2>Proposed plan</h2><p>Start with a copy of the measured room, then edit only the proposal.</p><button class="primary" onclick="startProposed()">Start from existing room</button></section>`;
  const plan = normalizeDesignPlan(doc.proposed);
  const warnings = checkPlan(plan);
  const undoCount = undoStacks.get(doc._id)?.length || 0;
  return `${jobSection(doc)}<section><div class="row-title"><div><h2>Proposed plan</h2><p class="muted">Snap: 1 inch · wheel or pinch to zoom · drag the empty plan to pan</p></div><button onclick="undoDesign()" ${undoCount ? '' : 'disabled'}>Undo (${undoCount})</button></div>
    <div class="actions design-tools"><button class="${designTool === 'select' ? 'on' : ''}" onclick="setDesignTool('select')">Select / move</button><button class="${designTool === 'remove-wall' ? 'on' : ''}" onclick="setDesignTool('remove-wall')">Remove / restore wall</button><button class="${designTool === 'add-wall' ? 'on' : ''}" onclick="setDesignTool('add-wall')">Add stud wall</button><button class="${designTool === 'move-opening' ? 'on' : ''}" onclick="setDesignTool('move-opening')">Move opening</button></div>
    <div class="design-layout"><div class="design-canvas">${designSvg(plan, warnings)}</div>${catalogPanel()}</div></section>
    <section><h2>Clearance checks</h2>${warnings.length ? `<ul class="warnings">${warnings.map((warning) => `<li>${esc(warning.message)}</li>`).join('')}</ul>` : '<p class="ok">No clearance warnings.</p>'}</section>${designSelectionEditor(plan)}
    <section><div class="row-title"><div><h2>Generate design</h2><p class="muted">Claude will use the measured room, proposed plan, decisions, requirements, and photos.</p></div><button class="primary" onclick="generateClaudeDesign()" ${designBusy ? 'disabled' : ''}>Generate design</button></div>${designBusy ? '<p class="progress">Generating the design… This can take several minutes.</p>' : ''}</section>${generatedDesign(doc)}`;
}

function selectDesign(itemId) {
  selectedDesignId = itemId;
  designTool = 'select';
  render();
}

function designPoint(event) {
  const svg = document.getElementById('design-svg');
  const point = svg.createSVGPoint();
  point.x = event.clientX; point.y = event.clientY;
  const transformed = point.matrixTransform(svg.getScreenCTM().inverse());
  return [transformed.x, transformed.y];
}

function showDraft(start, end, floor = false) {
  const line = document.getElementById('design-draft');
  const rect = document.getElementById('floor-draft');
  if (floor) {
    rect.setAttribute('visibility', 'visible');
    rect.setAttribute('x', Math.min(start[0], end[0])); rect.setAttribute('y', Math.min(start[1], end[1]));
    rect.setAttribute('width', Math.abs(end[0] - start[0])); rect.setAttribute('height', Math.abs(end[1] - start[1]));
  } else {
    line.setAttribute('visibility', 'visible');
    line.setAttribute('x1', start[0]); line.setAttribute('y1', start[1]); line.setAttribute('x2', end[0]); line.setAttribute('y2', end[1]);
  }
}

function projectOpening(plan, openingId, point) {
  const opening = plan.openings.find((candidate) => candidate.id === openingId);
  const segment = opening && planWallSegments(plan.walls).find(({ wall }) => wall.id === opening.wallId);
  if (!opening || !segment) return null;
  const dx = segment.end[0] - segment.start[0], dy = segment.end[1] - segment.start[1];
  const lengthSquared = dx * dx + dy * dy;
  const offset = lengthSquared ? ((point[0] - segment.start[0]) * dx + (point[1] - segment.start[1]) * dy) / Math.sqrt(lengthSquared) : 0;
  return Math.max(0, Math.min(snapInches(offset - opening.width / 2), segment.wall.length - opening.width));
}

function designPointerDown(event) {
  event.preventDefault();
  const current = room();
  if (!current?.proposed) return;
  const plan = normalizeDesignPlan(current.proposed);
  const point = designPoint(event);
  const svg = event.currentTarget;
  designPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  svg.setPointerCapture?.(event.pointerId);
  if (designPointers.size === 2) {
    const pointers = [...designPointers.values()];
    dragState = { type: 'pinch', distance: Math.hypot(pointers[1].x - pointers[0].x, pointers[1].y - pointers[0].y), view: { ...designView } };
    return;
  }
  if (designTool.startsWith('place:')) {
    const catalogId = designTool.slice(6), item = catalogItem(catalogId);
    const placed = placeCatalogItem(catalogId, point[0] - item.size.width / 2, point[1] - item.size.depth / 2, id());
    editProposed((next) => next.items.push(structuredClone(placed)));
    return;
  }
  if (designTool.startsWith('floor:')) {
    dragState = { type: 'floor', catalogId: designTool.slice(6), start: point, last: point };
    return;
  }
  if (designTool === 'add-wall') {
    dragState = { type: 'wall', start: point, last: point };
    return;
  }
  const wallElement = event.target.closest?.('[data-wall]');
  if (wallElement) {
    const wallId = wallElement.dataset.wall;
    if (designTool === 'remove-wall') {
      selectedDesignId = wallId;
      editProposed((next) => {
        const wall = next.walls.find((candidate) => candidate.id === wallId);
        if (wall) wall.status = wall.status === 'removed' ? (wall.start ? 'new' : 'existing') : 'removed';
      });
    } else {
      selectedDesignId = wallId; designTool = 'select'; render();
    }
    return;
  }
  const openingElement = event.target.closest?.('[data-opening]');
  if (openingElement) {
    selectedDesignId = openingElement.dataset.opening;
    if (designTool === 'move-opening') dragState = { type: 'opening', openingId: selectedDesignId, last: point };
    else { designTool = 'select'; render(); }
    return;
  }
  const itemElement = event.target.closest?.('[data-item]');
  if (itemElement && designTool === 'select') {
    selectedDesignId = itemElement.dataset.item;
    const item = selectedItem(plan);
    if (item) dragState = { type: 'item', itemId: item.id, start: point, origin: [item.x, item.y], last: [item.x, item.y], element: itemElement };
    return;
  }
  const floorElement = event.target.closest?.('[data-floor]');
  if (floorElement && designTool === 'select') {
    selectedDesignId = floorElement.dataset.floor; render(); return;
  }
  if (event.target.dataset.canvas) dragState = { type: 'pan', start: [event.clientX, event.clientY], view: { ...designView } };
}

function designPointerMove(event) {
  if (designPointers.has(event.pointerId)) designPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (!dragState) return;
  event.preventDefault();
  const svg = document.getElementById('design-svg');
  if (dragState.type === 'pinch' && designPointers.size >= 2) {
    const pointers = [...designPointers.values()];
    const distance = Math.hypot(pointers[1].x - pointers[0].x, pointers[1].y - pointers[0].y) || 1;
    const factor = dragState.distance / distance;
    const width = dragState.view.width * factor, height = dragState.view.height * factor;
    designView = { x: dragState.view.x + (dragState.view.width - width) / 2, y: dragState.view.y + (dragState.view.height - height) / 2, width, height };
    svg.setAttribute('viewBox', `${designView.x} ${designView.y} ${designView.width} ${designView.height}`);
    return;
  }
  if (dragState.type === 'pan') {
    const rect = svg.getBoundingClientRect();
    designView = { ...dragState.view, x: dragState.view.x - (event.clientX - dragState.start[0]) * dragState.view.width / rect.width, y: dragState.view.y - (event.clientY - dragState.start[1]) * dragState.view.height / rect.height };
    svg.setAttribute('viewBox', `${designView.x} ${designView.y} ${designView.width} ${designView.height}`);
    return;
  }
  const point = designPoint(event);
  if (dragState.type === 'item') {
    dragState.last = [snapInches(dragState.origin[0] + point[0] - dragState.start[0]), snapInches(dragState.origin[1] + point[1] - dragState.start[1])];
    dragState.element.setAttribute('transform', `translate(${dragState.last[0] - dragState.origin[0]} ${dragState.last[1] - dragState.origin[1]})`);
  } else if (dragState.type === 'wall' || dragState.type === 'floor') {
    dragState.last = [snapInches(point[0]), snapInches(point[1])];
    showDraft(dragState.start, dragState.last, dragState.type === 'floor');
  } else if (dragState.type === 'opening') {
    dragState.last = point;
    const current = room();
    const plan = normalizeDesignPlan(current.proposed);
    const opening = plan.openings.find((candidate) => candidate.id === dragState.openingId);
    const offset = projectOpening(plan, dragState.openingId, point);
    if (opening && offset != null) {
      const preview = placeOpening(plan.walls.filter((wall) => !wall.start || !wall.end), { ...opening, offset });
      document.querySelectorAll(`[data-opening="${dragState.openingId}"] line`).forEach((line) => {
        line.setAttribute('x1', preview.start[0]); line.setAttribute('y1', preview.start[1]); line.setAttribute('x2', preview.end[0]); line.setAttribute('y2', preview.end[1]);
      });
    }
  }
}

function designPointerUp(event) {
  const finished = dragState;
  designPointers.delete(event.pointerId);
  if (!finished) return;
  if (finished.type === 'pinch') { if (!designPointers.size) dragState = null; return; }
  dragState = null;
  if (finished.type === 'item') {
    if (finished.last[0] === finished.origin[0] && finished.last[1] === finished.origin[1]) { render(); return; }
    editProposed((plan) => { const item = plan.items.find((candidate) => candidate.id === finished.itemId); if (item) [item.x, item.y] = finished.last; });
  } else if (finished.type === 'wall') {
    const start = finished.start.map(snapInches), end = finished.last.map(snapInches);
    const length = Math.hypot(end[0] - start[0], end[1] - start[1]);
    if (length >= 1) {
      const wallId = id(); selectedDesignId = wallId;
      const wall = { id: wallId, length, turn: 'right', kind: 'stud', note: '', status: 'new', start, end };
      editProposed((plan) => plan.walls.push(structuredClone(wall)));
    } else render();
  } else if (finished.type === 'floor') {
    const x = snapInches(Math.min(finished.start[0], finished.last[0])), y = snapInches(Math.min(finished.start[1], finished.last[1]));
    const width = snapInches(Math.abs(finished.last[0] - finished.start[0])), depth = snapInches(Math.abs(finished.last[1] - finished.start[1]));
    if (width >= 1 && depth >= 1) {
      const area = { id: id(), catalogId: finished.catalogId, x, y, width, depth };
      editProposed((plan) => plan.flooringAreas.push(structuredClone(area)));
    }
    else render();
  } else if (finished.type === 'opening') {
    const current = room(), plan = normalizeDesignPlan(current.proposed);
    const offset = projectOpening(plan, finished.openingId, finished.last);
    if (offset != null) editProposed((next) => { const opening = next.openings.find((candidate) => candidate.id === finished.openingId); if (opening) opening.offset = offset; });
    else render();
  }
}

function designWheel(event) {
  event.preventDefault();
  const current = room(); if (!current?.proposed) return;
  const bounds = ensureDesignView(normalizeDesignPlan(current.proposed));
  const svg = event.currentTarget, rect = svg.getBoundingClientRect();
  const px = (event.clientX - rect.left) / rect.width, py = (event.clientY - rect.top) / rect.height;
  const factor = Math.exp(event.deltaY * 0.001);
  const width = Math.max(bounds.width / 4, Math.min(bounds.width * 4, designView.width * factor));
  const height = width * designView.height / designView.width;
  const anchorX = designView.x + px * designView.width, anchorY = designView.y + py * designView.height;
  designView = { x: anchorX - px * width, y: anchorY - py * height, width, height };
  svg.setAttribute('viewBox', `${designView.x} ${designView.y} ${designView.width} ${designView.height}`);
}

function renderRoomList() {
  document.getElementById('rooms').innerHTML = rooms.length
    ? rooms.map((item) => `<option value="${esc(item._id)}" ${item._id === currentId ? 'selected' : ''}>${esc(item.name)}</option>`).join('')
    : '<option>No rooms yet</option>';
}

let mountedStudioRoom = '';

function saveStudioJob(roomId, studioJob) {
  const target = rooms.find((item) => item._id === roomId);
  if (target) {
    if (studioJob) target.studioJob = studioJob;
    else delete target.studioJob;
  }
  return store.save(roomId, (fresh) => {
    if (!fresh) return undefined;
    const next = { ...fresh };
    if (studioJob) next.studioJob = studioJob;
    else delete next.studioJob;
    return next;
  });
}

function render() {
  if (!room() && rooms.length) setCurrent(rooms[0]._id);
  renderRoomList();
  document.querySelectorAll('.tabs button').forEach((button) => button.classList.toggle('on', button.dataset.tab === tab));
  document.querySelectorAll('.need-room').forEach((button) => { button.disabled = !room(); });
  const current = room();
  const app = document.getElementById('app');
  if (tab === 'studio' && current) {
    const root = document.getElementById('studio-root');
    if (root && mountedStudioRoom === current._id) {
      syncStudioRoom(current, jobs);
      return;
    }
    unmountStudio();
    mountedStudioRoom = current._id;
    app.innerHTML = '<div id="studio-root"></div>';
    mountStudio(document.getElementById('studio-root'), current, jobs, saveStudioJob);
    return;
  }
  unmountStudio();
  mountedStudioRoom = '';
  app.innerHTML = current
    ? { existing: existingScreen, inspiration: inspirationScreen, requirements: requirementsScreen, design: designScreen }[tab](current)
    : '<section><h2>No rooms yet</h2><p>Tap New room to start one.</p></section>';
  if (tab === 'inspiration') void loadThumbnails();
}

/** Redrawing now would throw away what is being typed, or the click on a button that is still held down. */
const busy = () => document.querySelector(':active') || document.activeElement?.matches('input, select, textarea');

/** Called on load and whenever this device or sync changes the database. */
export function update(nextRooms, nextJobs, nextQuotes = []) {
  if (saving) { stale = true; return; }
  rooms = nextRooms.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  jobs = nextJobs;
  quotes = nextQuotes;
  if (busy()) stale = true;
  else render();
}

export function start(nextStore) {
  store = nextStore;
  Object.assign(window, {
    newRoom, deleteRoom, set, setLength, addWall, deleteWall, addOpening, deleteOpening, addPoint, deletePoint,
    addPhoto, deletePhoto, addRequirement, deleteRequirement, render, startProposed, undoDesign, setDesignTool,
    askClaude, answerQuestion, generateClaudeDesign, copyClaudePlacements, makeQuote,
    rotateSelected, deleteSelected, setSelectedItemSize, setSelectedWallLength, setSelectedOpeningOffset, selectDesign,
    designPointerDown, designPointerMove, designPointerUp, designWheel,
  });
  document.getElementById('rooms').onchange = (event) => { setCurrent(event.target.value); render(); };
  document.querySelectorAll('.tabs button').forEach((button) => { button.onclick = () => { tab = button.dataset.tab; render(); }; });
  const catchUp = () => setTimeout(() => {
    if (stale && saving === 0 && !busy()) { stale = false; store.refresh(); }
  });
  document.addEventListener('focusout', catchUp);
  document.addEventListener('pointerup', catchUp);
  store.onSyncStatus((status) => { document.getElementById('sync').textContent = status; });
}
